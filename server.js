'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

// Load .env if present (zero-dependency)
const ENV_PATH = path.join(__dirname, '.env');
if (fs.existsSync(ENV_PATH)) {
  for (const line of fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (key && !(key in process.env)) process.env[key] = val;
  }
}

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data', 'processed');
const LIVE_CACHE_DIR = path.join(__dirname, 'data', 'live_cache');
const RAPIDAPI_KEY = (process.env.RAPIDAPI_KEY || '').trim();
const RAPIDAPI_HOST = (process.env.RAPIDAPI_HOST || 'irctc1.p.rapidapi.com').trim();
const LIVE_CACHE_TTL_MS = Math.max(1, Number(process.env.LIVE_CACHE_TTL_HOURS) || 24) * 3600 * 1000;

if (!fs.existsSync(LIVE_CACHE_DIR)) fs.mkdirSync(LIVE_CACHE_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Load & Index Indian Railways Dataset
// ---------------------------------------------------------------------------
const t0 = Date.now();
const meta = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'meta.json'), 'utf8'));
const stations = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'stations.json'), 'utf8'));
const rawTrains = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'trains.json'), 'utf8'));

const stationMap = new Map();
const aliasToCode = new Map();
const stationsWithCoords = [];

for (const s of stations) {
  stationMap.set(s.code, s);
  aliasToCode.set(s.code.toUpperCase(), s.code);
  if (Array.isArray(s.aliases)) {
    for (const a of s.aliases) {
      aliasToCode.set(String(a).toUpperCase(), s.code);
    }
  }
  if (s.lat !== null && s.lon !== null && Number.isFinite(s.lat) && Number.isFinite(s.lon)) {
    stationsWithCoords.push(s);
  }
}

// Build train objects and station -> [{trainIdx, stopIdx}] inverted index
const trains = [];
const stationIndex = new Map(); // code -> Array<[trainIdx, stopIdx]>

for (let ti = 0; ti < rawTrains.length; ti++) {
  const [no, name, type, days, updated, stops] = rawTrains[ti];
  trains.push({ no, name, type, days, updated: !!updated, stops });
  for (let si = 0; si < stops.length; si++) {
    const code = stops[si][0];
    let list = stationIndex.get(code);
    if (!list) {
      list = [];
      stationIndex.set(code, list);
    }
    list.push([ti, si]);
  }
}

console.log(
  `RouteFlex loaded ${stations.length} stations, ${trains.length} trains, ${meta.totalStops} stops in ${Date.now() - t0}ms`
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function resolveStation(input) {
  if (!input) return null;
  const q = String(input).trim().toUpperCase();
  if (aliasToCode.has(q)) return stationMap.get(aliasToCode.get(q));
  // Try exact name match
  for (const s of stations) {
    if (s.name.toUpperCase() === q) return s;
  }
  return null;
}

function fmtHM(absMin) {
  const m = ((absMin % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function fmtDuration(mins) {
  const m = Math.max(0, Math.round(mins));
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h > 0 ? `${h}h ${String(r).padStart(2, '0')}m` : `${r}m`;
}

function safetyLevel(gapMin) {
  if (gapMin >= 360) return { key: 'ultra', label: 'Delay-Proof', score: 4 };
  if (gapMin >= 240) return { key: 'safe', label: 'Safe Buffer', score: 3 };
  if (gapMin >= 120) return { key: 'moderate', label: 'Moderate', score: 2 };
  return { key: 'tight', label: 'Tight / Risky', score: 1 };
}

function estimateRoadKm(straightKm) {
  // Typical Indian road/rail winding factor ~1.22x
  return Math.round(straightKm * 1.22);
}

function parseLiveHM(str) {
  if (!str || typeof str !== 'string') return null;
  const m = str.trim().match(/^(\d{1,2})[:.](\d{2})$/);
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

function applyLiveOverlay(leg) {
  if (!leg || !leg.trainNo) return leg;
  const cached = readLiveCache(leg.trainNo);
  if (!cached || !Array.isArray(cached.stops)) return leg;
  const fromStop = cached.stops.find((s) => s.code === leg.fromCode);
  const toStop = cached.stops.find((s) => s.code === leg.toCode);
  if (!fromStop || !toStop) return leg;

  const depStr = fromStop.departure && fromStop.departure !== 'Dest' && fromStop.departure !== '—'
    ? fromStop.departure
    : fromStop.arrival;
  const arrStr = toStop.arrival && toStop.arrival !== 'Source' && toStop.arrival !== '—'
    ? toStop.arrival
    : toStop.departure;

  const depMod = parseLiveHM(depStr);
  const arrMod = parseLiveHM(arrStr);
  if (depMod === null || arrMod === null) return leg;

  const depDay = Number(fromStop.day || leg.depDay || 1);
  const arrDay = Number(toStop.day || leg.arrDay || depDay);
  const depAbs = (depDay - 1) * 1440 + depMod;
  const arrAbs = (arrDay - 1) * 1440 + arrMod;
  const durationMin = Math.max(0, arrAbs - depAbs);

  return {
    ...leg,
    depTime: depStr,
    arrTime: arrStr,
    depMod,
    arrMod,
    depDay,
    arrDay,
    dayDiff: arrDay - depDay,
    durationMin,
    durationText: fmtDuration(durationMin),
    days: cached.days || leg.days,
    halts: Math.max(0, (toStop.seq || 0) - (fromStop.seq || 0) - 1),
    updated: true,
    liveSynced: true,
  };
}

function formatLeg(train, fromIdx, toIdx) {
  const fromStop = train.stops[fromIdx];
  const toStop = train.stops[toIdx];
  const fromSt = stationMap.get(fromStop[0]);
  const toSt = stationMap.get(toStop[0]);
  const depAbs = fromStop[2];
  const arrAbs = toStop[1];
  const durationMin = Math.max(0, arrAbs - depAbs);
  const depDay = Math.floor(depAbs / 1440) + 1;
  const arrDay = Math.floor(arrAbs / 1440) + 1;
  const distKm =
    fromSt && toSt && fromSt.lat !== null && toSt.lat !== null
      ? Math.round(haversineKm(fromSt.lat, fromSt.lon, toSt.lat, toSt.lon) * 1.18)
      : null;

  return applyLiveOverlay({
    trainNo: train.no,
    trainName: train.name,
    trainType: train.type,
    days: train.days,
    updated: train.updated,
    fromCode: fromStop[0],
    fromName: fromSt ? fromSt.name : fromStop[0],
    fromLat: fromSt ? fromSt.lat : null,
    fromLon: fromSt ? fromSt.lon : null,
    toCode: toStop[0],
    toName: toSt ? toSt.name : toStop[0],
    toLat: toSt ? toSt.lat : null,
    toLon: toSt ? toSt.lon : null,
    depTime: fmtHM(depAbs),
    arrTime: fmtHM(arrAbs),
    depMod: ((depAbs % 1440) + 1440) % 1440,
    arrMod: ((arrAbs % 1440) + 1440) % 1440,
    dayDiff: arrDay - depDay,
    depDay,
    arrDay,
    durationMin,
    durationText: fmtDuration(durationMin),
    halts: toIdx - fromIdx - 1,
    estDistanceKm: distKm,
  });
}

function getNearbyStations(originSt, radiusKm, minTrains = 1, limit = 60) {
  if (!originSt || originSt.lat === null || originSt.lon === null) return [];
  const results = [];
  for (const s of stationsWithCoords) {
    if (s.code === originSt.code) continue;
    if (s.trainCount < minTrains) continue;
    const d = haversineKm(originSt.lat, originSt.lon, s.lat, s.lon);
    if (d <= radiusKm) {
      results.push({
        code: s.code,
        name: s.name,
        lat: s.lat,
        lon: s.lon,
        state: s.state,
        zone: s.zone,
        trainCount: s.trainCount,
        distanceKm: Math.round(d * 10) / 10,
        estRoadKm: estimateRoadKm(d),
      });
    }
  }
  results.sort((a, b) => a.distanceKm - b.distanceKm);
  return results.slice(0, limit);
}

// Find all direct trains between a set of origin stations and a set of dest stations
function findDirectTrains(fromCodesMap, toCodesMap) {
  const results = [];
  const seenKey = new Set();

  // Map dest trainIdx -> earliest stopIdx in toCodesMap (per dest code)
  const destTrains = new Map(); // trainIdx -> Array<[destCode, stopIdx]>
  for (const [dCode] of toCodesMap) {
    const entries = stationIndex.get(dCode);
    if (!entries) continue;
    for (const [ti, si] of entries) {
      let arr = destTrains.get(ti);
      if (!arr) {
        arr = [];
        destTrains.set(ti, arr);
      }
      arr.push([dCode, si]);
    }
  }

  for (const [oCode, oDist] of fromCodesMap) {
    const entries = stationIndex.get(oCode);
    if (!entries) continue;
    for (const [ti, oi] of entries) {
      const dList = destTrains.get(ti);
      if (!dList) continue;
      for (const [dCode, di] of dList) {
        if (oi >= di) continue; // Wrong direction
        const key = `${ti}:${oCode}:${dCode}`;
        if (seenKey.has(key)) continue;
        seenKey.add(key);

        const train = trains[ti];
        const leg = formatLeg(train, oi, di);
        const dDist = toCodesMap.get(dCode) || 0;
        results.push({
          ...leg,
          boardingDistanceKm: Math.round(oDist * 10) / 10,
          estBoardingRoadKm: oDist > 0 ? estimateRoadKm(oDist) : 0,
          destDistanceKm: Math.round(dDist * 10) / 10,
          isExactOrigin: oDist === 0,
          isExactDest: dDist === 0,
        });
      }
    }
  }

  // Deduplicate same train if it passes multiple nearby origins:
  // keep exact origin first; else prefer major junction within ~12km, else closest
  const bestByTrain = new Map();
  for (const r of results) {
    const existing = bestByTrain.get(r.trainNo);
    if (!existing) {
      bestByTrain.set(r.trainNo, r);
      continue;
    }
    if (r.isExactOrigin && !existing.isExactOrigin) {
      bestByTrain.set(r.trainNo, r);
    } else if (r.isExactOrigin === existing.isExactOrigin) {
      const distDiff = r.boardingDistanceKm - existing.boardingDistanceKm;
      const rTc = (stationMap.get(r.fromCode) || {}).trainCount || 0;
      const eTc = (stationMap.get(existing.fromCode) || {}).trainCount || 0;
      if (Math.abs(distDiff) <= 12) {
        if (rTc > eTc) bestByTrain.set(r.trainNo, r);
      } else if (distDiff < 0) {
        bestByTrain.set(r.trainNo, r);
      }
    }
  }

  return Array.from(bestByTrain.values());
}

// Find two-train connecting plans: fromCodesMap -> hub -> destCode
function findTwoTrainPlans(originSt, destSt, fromCodesMap, minGapMin, maxGapMin, maxPlans = 45) {
  const directDistKm =
    originSt.lat !== null && destSt.lat !== null
      ? haversineKm(originSt.lat, originSt.lon, destSt.lat, destSt.lon)
      : 1000;
  const maxTotalDistKm = Math.max(directDistKm * 1.48, directDistKm + 260);

  // Pick top boarding stations (exact origin + up to 5 major nearby hubs)
  const sortedOrigins = Array.from(fromCodesMap.entries())
    .map(([code, dist]) => ({ code, dist, tc: (stationMap.get(code) || {}).trainCount || 0 }))
    .sort((a, b) => {
      if (a.dist === 0) return -1;
      if (b.dist === 0) return 1;
      return b.tc - a.tc;
    })
    .slice(0, 6);

  // Build Leg 2 candidates: for every train reaching destSt, record all earlier stops H (hubs)
  // hubCode -> Array<{ti, hi, di, depMod, durationMin}>
  const leg2ByHub = new Map();
  const destEntries = stationIndex.get(destSt.code) || [];

  for (const [ti, di] of destEntries) {
    const train = trains[ti];
    // Walk stops before di
    for (let hi = 0; hi < di; hi++) {
      const hCode = train.stops[hi][0];
      if (fromCodesMap.has(hCode)) continue; // Already a boarding station
      const hSt = stationMap.get(hCode);
      if (!hSt || hSt.trainCount < 12) continue; // Prefer meaningful stations/junctions as transfer hubs

      let list = leg2ByHub.get(hCode);
      if (!list) {
        list = [];
        leg2ByHub.set(hCode, list);
      }
      const depAbs = train.stops[hi][2];
      const arrAbs = train.stops[di][1];
      const dur = arrAbs - depAbs;
      if (dur <= 0) continue;
      list.push({
        ti,
        hi,
        di,
        depMod: ((depAbs % 1440) + 1440) % 1440,
        durationMin: dur,
      });
    }
  }

  // Keep only fastest/best Leg 2 options per hub to keep search super fast
  for (const [hCode, list] of leg2ByHub) {
    list.sort((a, b) => a.durationMin - b.durationMin);
    if (list.length > 22) leg2ByHub.set(hCode, list.slice(0, 22));
  }

  const plans = [];
  const hubPlanCount = new Map();

  for (const orig of sortedOrigins) {
    const origEntries = stationIndex.get(orig.code) || [];
    for (const [ti1, oi] of origEntries) {
      const t1 = trains[ti1];
      for (let hi1 = oi + 1; hi1 < t1.stops.length; hi1++) {
        const hCode = t1.stops[hi1][0];
        if (hCode === destSt.code) continue; // Direct train handled separately
        const leg2List = leg2ByHub.get(hCode);
        if (!leg2List) continue;

        const hSt = stationMap.get(hCode);
        // Geometric detour check
        if (hSt && hSt.lat !== null && originSt.lat !== null && destSt.lat !== null) {
          const d1 = haversineKm(originSt.lat, originSt.lon, hSt.lat, hSt.lon);
          const d2 = haversineKm(hSt.lat, hSt.lon, destSt.lat, destSt.lon);
          if (d1 + d2 > maxTotalDistKm) continue;
          if (d1 < 25 || d2 < 25) continue; // Avoid pointless tiny hops
        }

        const t1DepAbs = t1.stops[oi][2];
        const t1ArrAbs = t1.stops[hi1][1];
        const t1Dur = t1ArrAbs - t1DepAbs;
        if (t1Dur <= 0) continue;
        const t1ArrMod = ((t1ArrAbs % 1440) + 1440) % 1440;

        for (const l2 of leg2List) {
          if (l2.ti === ti1) continue; // Same train isn't a transfer
          let gapMin = ((l2.depMod - t1ArrMod) % 1440 + 1440) % 1440;
          if (gapMin < minGapMin) gapMin += 1440;
          if (gapMin < minGapMin || gapMin > maxGapMin) continue;

          const totalDurationMin = t1Dur + gapMin + l2.durationMin;
          plans.push({
            ti1,
            oi,
            hi1,
            ti2: l2.ti,
            hi2: l2.hi,
            di: l2.di,
            hCode,
            oCode: orig.code,
            oDist: orig.dist,
            gapMin,
            totalDurationMin,
            travelDurationMin: t1Dur + l2.durationMin,
          });
        }
      }
    }
  }

  // Sort by exact-origin preference (tiny bonus) + totalDurationMin ascending
  plans.sort((a, b) => {
    const aScore = a.totalDurationMin + (a.oDist > 0 ? Math.min(a.oDist * 1.2, 180) : 0);
    const bScore = b.totalDurationMin + (b.oDist > 0 ? Math.min(b.oDist * 1.2, 180) : 0);
    return aScore - bScore;
  });

  // Select diverse plans (max 3 per transfer hub, and avoid duplicate train pairs)
  const finalPlans = [];
  const usedPairs = new Set();

  for (const p of plans) {
    const pairKey = `${p.ti1}:${p.ti2}`;
    if (usedPairs.has(pairKey)) continue;
    const hc = hubPlanCount.get(p.hCode) || 0;
    if (hc >= 3) continue;

    usedPairs.add(pairKey);
    hubPlanCount.set(p.hCode, hc + 1);

    const leg1 = formatLeg(trains[p.ti1], p.oi, p.hi1);
    const leg2 = formatLeg(trains[p.ti2], p.hi2, p.di);
    const hSt = stationMap.get(p.hCode);
    const totalDaySpan = Math.floor((leg1.depMod + p.totalDurationMin) / 1440);
    const safety = safetyLevel(p.gapMin);

    finalPlans.push({
      id: `${leg1.trainNo}-${p.hCode}-${leg2.trainNo}`,
      boardingCode: p.oCode,
      boardingName: leg1.fromName,
      boardingDistanceKm: Math.round(p.oDist * 10) / 10,
      estBoardingRoadKm: p.oDist > 0 ? estimateRoadKm(p.oDist) : 0,
      isExactOrigin: p.oDist === 0,
      hubCode: p.hCode,
      hubName: hSt ? hSt.name : p.hCode,
      hubLat: hSt ? hSt.lat : null,
      hubLon: hSt ? hSt.lon : null,
      hubTrainCount: hSt ? hSt.trainCount : 0,
      gapMin: p.gapMin,
      gapText: fmtDuration(p.gapMin),
      safety,
      travelDurationMin: p.travelDurationMin,
      travelDurationText: fmtDuration(p.travelDurationMin),
      totalDurationMin: p.totalDurationMin,
      totalDurationText: fmtDuration(p.totalDurationMin),
      totalDaySpan,
      leg1,
      leg2,
      estTotalDistanceKm:
        (leg1.estDistanceKm || 0) + (leg2.estDistanceKm || 0) || null,
    });

    if (finalPlans.length >= maxPlans) break;
  }

  return finalPlans;
}

// ---------------------------------------------------------------------------
// Pluggable Live Timetable API + Disk Cache
// ---------------------------------------------------------------------------
const liveMemCache = new Map();

function getLiveCacheFile(trainNo) {
  return path.join(LIVE_CACHE_DIR, `${String(trainNo).replace(/[^0-9A-Za-z_-]/g, '')}.json`);
}

function readLiveCache(trainNo) {
  const mem = liveMemCache.get(trainNo);
  if (mem && Date.now() - mem.fetchedAt < LIVE_CACHE_TTL_MS) return mem;
  const file = getLiveCacheFile(trainNo);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && parsed.fetchedAt && Date.now() - parsed.fetchedAt < LIVE_CACHE_TTL_MS) {
      liveMemCache.set(trainNo, parsed);
      return parsed;
    }
  } catch (_) {}
  return null;
}

function writeLiveCache(trainNo, payload) {
  const entry = { ...payload, fetchedAt: Date.now() };
  liveMemCache.set(trainNo, entry);
  try {
    fs.writeFileSync(getLiveCacheFile(trainNo), JSON.stringify(entry), 'utf8');
  } catch (_) {}
  return entry;
}

function toDDMMYYYY(isoDate) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : isoDate;
}

function fetchRapidApiBetweenStations(fromCode, toCode, dateStr) {
  return new Promise((resolve, reject) => {
    const apiPath = RAPIDAPI_HOST.includes('irctc-indian-railway-pnr-status')
      ? `/between/${encodeURIComponent(fromCode)}/${encodeURIComponent(toCode)}?date=${encodeURIComponent(toDDMMYYYY(dateStr))}`
      : `/api/v3/trainBetweenStations?fromStationCode=${encodeURIComponent(fromCode)}&toStationCode=${encodeURIComponent(toCode)}&dateOfJourney=${encodeURIComponent(dateStr)}`;
    const req = https.request(
      {
        hostname: RAPIDAPI_HOST,
        path: apiPath,
        method: 'GET',
        headers: {
          'x-rapidapi-key': RAPIDAPI_KEY,
          'x-rapidapi-host': RAPIDAPI_HOST,
        },
        timeout: 15000,
      },
      (resp) => {
        let body = '';
        resp.on('data', (chunk) => (body += chunk));
        resp.on('end', () => {
          if (resp.statusCode < 200 || resp.statusCode >= 300) {
            return reject(new Error(`Live TBS API returned HTTP ${resp.statusCode}`));
          }
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            reject(new Error('Invalid JSON from live TBS API'));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Live TBS API timed out')));
    req.on('error', reject);
    req.end();
  });
}

function getDefaultJourneyDate() {
  const d = new Date(Date.now() + 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function normalizeBetweenStationsItem(item, originSt, destSt) {
  const no = String(item.train_number || item.train_no || '').trim();
  if (!no) return null;
  const fromCode = String(item.from || item.from_stn_code || originSt.code).trim().toUpperCase();
  const toCode = String(item.to || item.to_stn_code || destSt.code).trim().toUpperCase();
  const fSt = stationMap.get(fromCode) || originSt;
  const tSt = stationMap.get(toCode) || destSt;
  const depStr = fmtLiveTime(item.from_std || item.from_sta || item.from_time, '—');
  const arrStr = fmtLiveTime(item.to_sta || item.to_std || item.to_time, '—');
  const depMod = parseLiveHM(depStr) ?? 0;
  const arrMod = parseLiveHM(arrStr) ?? 0;
  const rawDur = String(item.duration || item.travel_time || '0:0').replace('.', ':');
  const durParts = rawDur.split(':');
  const durationMin = (parseInt(durParts[0], 10) || 0) * 60 + (parseInt(durParts[1], 10) || 0);
  const daysArr = Array.isArray(item.run_days) ? item.run_days : (Array.isArray(item.runs_on) ? item.runs_on : null);
  const runDays = daysArr
    ? (daysArr.length === 7 ? 'Daily' : daysArr.join(', '))
    : 'Check IRCTC';
  const fromDist = fSt.lat !== null && originSt.lat !== null && fromCode !== originSt.code
    ? Math.round(haversineKm(originSt.lat, originSt.lon, fSt.lat, fSt.lon) * 10) / 10
    : 0;
  const toDist = tSt.lat !== null && destSt.lat !== null && toCode !== destSt.code
    ? Math.round(haversineKm(destSt.lat, destSt.lon, tSt.lat, tSt.lon) * 10) / 10
    : 0;
  const computedDayDiff = durationMin > 0
    ? Math.max(0, Math.floor((depMod + durationMin) / 1440))
    : Math.max(0, Number(item.to_day || 0) - Number(item.from_day || 0));

  return {
    trainNo: no,
    trainName: item.train_name || no,
    trainType: inferTrainTypeSimple(no, item.train_type || item.train_name || ''),
    days: runDays,
    updated: true,
    liveSynced: true,
    fromCode,
    fromName: fSt.name || item.from_station_name || item.from_stn_name || fromCode,
    fromLat: fSt.lat,
    fromLon: fSt.lon,
    toCode,
    toName: tSt.name || item.to_station_name || item.to_stn_name || toCode,
    toLat: tSt.lat,
    toLon: tSt.lon,
    depTime: depStr,
    arrTime: arrStr,
    depMod,
    arrMod,
    dayDiff: computedDayDiff,
    depDay: Number(item.from_day || 0) + 1,
    arrDay: computedDayDiff + 1,
    durationMin,
    durationText: fmtDuration(durationMin),
    halts: Number(item.halt_stn || 0),
    estDistanceKm: Number(item.distance || 0) || null,
    boardingDistanceKm: fromDist,
    estBoardingRoadKm: fromDist > 0 ? estimateRoadKm(fromDist) : 0,
    destDistanceKm: toDist,
    isExactOrigin: fromDist === 0,
    isExactDest: toDist === 0,
  };
}

function inferTrainTypeSimple(no, label) {
  const u = String(label || '').toUpperCase();
  if (u.includes('VANDE BHARAT')) return 'VB';
  if (u.includes('RAJDHANI')) return 'RAJ';
  if (u.includes('SHATABDI')) return 'SHT';
  if (u.includes('DURONTO')) return 'DUR';
  if (u.includes('HUMSAFAR')) return 'HUM';
  if (u.includes('GARIB')) return 'GR';
  if (u.includes('SUPERFAST') || String(no).startsWith('12') || String(no).startsWith('22')) return 'SF';
  return 'EXP';
}

async function getLiveBetweenStations(originSt, destSt, dateStr) {
  if (!RAPIDAPI_KEY) return { fetched: false, items: [] };
  const cacheKey = `tbs_${originSt.code}_${destSt.code}_${dateStr}`;
  const cached = readLiveCache(cacheKey);
  if (cached && Array.isArray(cached.items)) return { fetched: true, items: cached.items };
  try {
    const apiJson = await fetchRapidApiBetweenStations(originSt.code, destSt.code, dateStr);
    const rawList = Array.isArray(apiJson && apiJson.data)
      ? apiJson.data
      : (Array.isArray(apiJson && apiJson.data && apiJson.data.trains) ? apiJson.data.trains : []);
    const items = rawList
      .map((item) => normalizeBetweenStationsItem(item, originSt, destSt))
      .filter(Boolean);
    writeLiveCache(cacheKey, { items });
    return { fetched: true, items };
  } catch (_) {
    return { fetched: false, items: [] };
  }
}

function fetchRapidApiPath(apiPath) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: RAPIDAPI_HOST,
        path: apiPath,
        method: 'GET',
        headers: {
          'x-rapidapi-key': RAPIDAPI_KEY,
          'x-rapidapi-host': RAPIDAPI_HOST,
        },
        timeout: 15000,
      },
      (resp) => {
        let body = '';
        resp.on('data', (chunk) => (body += chunk));
        resp.on('end', () => {
          if (resp.statusCode < 200 || resp.statusCode >= 300) {
            return reject(new Error(`Live API returned HTTP ${resp.statusCode}`));
          }
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            reject(new Error('Invalid JSON from live API'));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Live API request timed out')));
    req.on('error', reject);
    req.end();
  });
}

function fetchRapidApiTrainSchedule(trainNo) {
  return new Promise((resolve, reject) => {
    const apiPath = RAPIDAPI_HOST.includes('irctc-indian-railway-pnr-status')
      ? `/schedule/${encodeURIComponent(trainNo)}`
      : `/api/v1/getTrainSchedule?trainNo=${encodeURIComponent(trainNo)}`;
    const req = https.request(
      {
        hostname: RAPIDAPI_HOST,
        path: apiPath,
        method: 'GET',
        headers: {
          'x-rapidapi-key': RAPIDAPI_KEY,
          'x-rapidapi-host': RAPIDAPI_HOST,
        },
        timeout: 15000,
      },
      (resp) => {
        let body = '';
        resp.on('data', (chunk) => (body += chunk));
        resp.on('end', () => {
          if (resp.statusCode < 200 || resp.statusCode >= 300) {
            return reject(new Error(`Live API returned HTTP ${resp.statusCode}`));
          }
          try {
            const json = JSON.parse(body);
            resolve(json);
          } catch (e) {
            reject(new Error('Invalid JSON from live API'));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Live API request timed out'));
    });
    req.on('error', reject);
    req.end();
  });
}

function fmtLiveTime(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'number' && Number.isFinite(val)) return fmtHM(val);
  if (typeof val === 'string') {
    const s = val.trim();
    if (/^\d+$/.test(s)) return fmtHM(Number(s));
    const dot = s.match(/^(\d{1,2})\.(\d{2})$/);
    if (dot) return `${String(dot[1]).padStart(2, '0')}:${dot[2]}`;
    return s;
  }
  return String(val);
}

function normalizeLiveSchedule(trainNo, apiJson) {
  const rawRoute =
    (apiJson && apiJson.data && (apiJson.data.route || apiJson.data.stations)) || [];
  if (!Array.isArray(rawRoute) || !rawRoute.length) return null;

  // Keep only real commercial stops when the API provides the `stop` boolean flag
  const hasStopFlag = rawRoute.some((s) => typeof s.stop === 'boolean');
  const filteredRoute = hasStopFlag
    ? rawRoute.filter((s, idx) => idx === 0 || idx === rawRoute.length - 1 || s.stop === true)
    : rawRoute;

  const stops = filteredRoute.map((s, idx) => {
    const code = String(s.station_code || s.stationCode || s.code || '').trim().toUpperCase();
    const st = stationMap.get(code);
    const arrRaw = s.sta ?? s.arrivalTime ?? s.arr ?? s.arrival_time ?? s.arr_time ?? s.arrival ?? s.schArrTime;
    const depRaw = s.std ?? s.departureTime ?? s.dep ?? s.departure_time ?? s.dep_time ?? s.departure ?? s.schDepTime;
    const arrStr = idx === 0 ? 'Source' : fmtLiveTime(arrRaw, '—');
    const depStr = idx === filteredRoute.length - 1 ? 'Dest' : fmtLiveTime(depRaw, arrStr === 'Source' ? fmtLiveTime(arrRaw, '—') : arrStr);
    const dayNum = Number(s.day || s.dayCount || (typeof arrRaw === 'number' ? Math.floor(arrRaw / 1440) + 1 : 1)) || 1;
    return {
      seq: idx + 1,
      code,
      name: s.station_name || s.stationName || s.name || (st ? st.name : code),
      lat: st ? st.lat : null,
      lon: st ? st.lon : null,
      arrival: arrStr,
      departure: depStr,
      haltMin: Number(s.halt || s.haltTime || s.halt_time || 0) || 0,
      day: dayNum,
    };
  });

  const dataObj = (apiJson && apiJson.data) || {};
  let daysText = 'See IRCTC';
  if (Array.isArray(dataObj.runDays)) {
    daysText = dataObj.runDays.join(', ');
  } else if (dataObj.runDays && typeof dataObj.runDays === 'object') {
    const order = [['mon', 'Mon'], ['tue', 'Tue'], ['wed', 'Wed'], ['thu', 'Thu'], ['fri', 'Fri'], ['sat', 'Sat'], ['sun', 'Sun']];
    const active = order.filter(([k]) => dataObj.runDays[k]).map(([, label]) => label);
    daysText = active.length === 7 ? 'Daily' : (active.join(', ') || 'See IRCTC');
  } else if (typeof dataObj.runDays === 'string') {
    daysText = dataObj.runDays;
  }
  return {
    trainNo,
    trainName: dataObj.trainName || dataObj.train_name || trainNo,
    trainType: dataObj.trainType || 'EXP',
    days: daysText,
    updated: true,
    source: 'live',
    totalStops: stops.length,
    stops,
  };
}

// ---------------------------------------------------------------------------
// HTTP Helpers
// ---------------------------------------------------------------------------
function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(reqPath, res) {
  let cleanPath = reqPath === '/' ? '/index.html' : reqPath;
  cleanPath = path.normalize(cleanPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, cleanPath);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(fullPath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        // Fallback to index.html for SPA
        fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, html) => {
          if (err2) {
            res.writeHead(404);
            res.end('Not Found');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
        });
        return;
      }
      res.writeHead(500);
      res.end('Internal Server Error');
      return;
    }
    const ext = path.extname(fullPath);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

// ---------------------------------------------------------------------------
// Smart SEO Landing Pages
// ---------------------------------------------------------------------------
const SEO_ROUTES = {
  '/hajipur-to-katpadi-trains': { from: 'HJP', to: 'KPD', title: 'Hajipur (HJP) to Katpadi (KPD) Trains' },
  '/patna-to-katpadi-trains': { from: 'PNBE', to: 'KPD', title: 'Patna (PNBE) to Katpadi (KPD) Trains' },
  '/patna-to-bengaluru-trains': { from: 'PNBE', to: 'SBC', title: 'Patna (PNBE) to Bengaluru (SBC) Trains' },
  '/darbhanga-to-chennai-trains': { from: 'DBG', to: 'MAS', title: 'Darbhanga (DBG) to Chennai (MAS) Trains' },
  '/gorakhpur-to-bengaluru-trains': { from: 'GKP', to: 'SBC', title: 'Gorakhpur (GKP) to Bengaluru (SBC) Trains' },
  '/muzaffarpur-to-mumbai-trains': { from: 'MFP', to: 'CSMT', title: 'Muzaffarpur (MFP) to Mumbai (CSMT) Trains' },
  '/patna-to-trivandrum-trains': { from: 'PNBE', to: 'TVC', title: 'Patna (PNBE) to Trivandrum (TVC) Trains' },
  '/ranchi-to-delhi-trains': { from: 'RNC', to: 'NDLS', title: 'Ranchi (RNC) to New Delhi (NDLS) Trains' },
};

function serveSeoPage(routeInfo, host, res) {
  const originSt = resolveStation(routeInfo.from);
  const destSt = resolveStation(routeInfo.to);
  const fromMap = new Map([[originSt.code, 0]]);
  const toMap = new Map([[destSt.code, 0]]);
  const nearbyFrom = getNearbyStations(originSt, 200, 1, 500);
  const nearbyTo = getNearbyStations(destSt, 200, 1, 400);
  const allFrom = new Map([[originSt.code, 0]]);
  for (const s of nearbyFrom) allFrom.set(s.code, s.distanceKm);
  const allTo = new Map([[destSt.code, 0]]);
  for (const s of nearbyTo) allTo.set(s.code, s.distanceKm);

  const exact = findDirectTrains(fromMap, toMap);
  const nearby = findDirectTrains(allFrom, allTo).filter(
    (t) => !exact.some((e) => e.trainNo === t.trainNo)
  );
  const baseUrl = `https://${host}`;
  const plannerUrl = `/?from=${originSt.code}&to=${destSt.code}&radius=200`;
  const desc = `Find ${exact.length} direct trains and ${nearby.length} nearby-station trains from ${originSt.name} (${originSt.code}) to ${destSt.name} (${destSt.code}), plus delay-safe 2-train connections on RouteFlex.`;

  const rows = [...exact, ...nearby.slice(0, 12)]
    .map(
      (t) => `<tr><td><strong>${t.trainNo}</strong></td><td>${t.trainName}</td><td>${t.fromCode} (${t.depTime})</td><td>${t.toCode} (${t.arrTime})</td><td>${t.durationText}</td></tr>`
    )
    .join('');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1.0"/>
  <title>${routeInfo.title} — Nearby &amp; 2-Train Plans | RouteFlex</title>
  <meta name="description" content="${desc}"/>
  <meta property="og:title" content="${routeInfo.title} | RouteFlex"/>
  <meta property="og:description" content="${desc}"/>
  <meta property="og:url" content="${baseUrl}"/>
  <link rel="stylesheet" href="/styles.css"/>
</head>
<body style="background:#f3f6fb">
  <header class="topbar"><div class="container topbar-inner"><a href="/" class="brand" style="color:#fff;text-decoration:none"><span class="brand-name">Route<span>Flex</span></span></a></div></header>
  <main class="container" style="padding:36px 20px;max-width:920px">
    <div style="background:#fff;padding:28px;border-radius:16px;border:1px solid #e2e8f2;box-shadow:0 10px 30px rgba(15,23,42,.06)">
      <h1 style="margin:0 0 8px;font-size:1.75rem">${routeInfo.title}</h1>
      <p style="color:#526077;margin:0 0 18px">${desc}</p>
      <a href="${plannerUrl}" class="search-btn" style="text-decoration:none;margin-bottom:22px">Open Interactive Map &amp; 2-Train Planner →</a>
      <h2 style="font-size:1.05rem;margin:18px 0 10px">Direct &amp; Nearby Trains (within 200 km)</h2>
      <div style="overflow-x:auto">
        <table class="tt-table"><thead><tr><th>Train No</th><th>Train Name</th><th>From</th><th>To</th><th>Duration</th></tr></thead><tbody>${rows}</tbody></table>
      </div>
    </div>
  </main>
</body>
</html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

// ---------------------------------------------------------------------------
// API Router
// ---------------------------------------------------------------------------
const server = http.createServer((req, res) => {
  const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = parsed.pathname;

  if (p === '/sitemap.xml') {
    const host = req.headers.host || 'routeflex-kik3.onrender.com';
    const urls = ['/', ...Object.keys(SEO_ROUTES)]
      .map((u) => `<url><loc>https://${host}${u}</loc></url>`)
      .join('');
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
    return res.end(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`);
  }

  if (SEO_ROUTES[p]) {
    return serveSeoPage(SEO_ROUTES[p], req.headers.host || 'routeflex-kik3.onrender.com', res);
  }

  if (p === '/api/meta') {
    return sendJson(res, 200, meta);
  }

  if (p === '/api/stations/search') {
    const q = (parsed.searchParams.get('q') || '').trim().toUpperCase();
    const limit = Math.min(Math.max(parseInt(parsed.searchParams.get('limit') || '12', 10) || 12, 1), 30);

    if (!q) {
      // Return popular Indian Railways junctions
      const popular = ['HJP', 'KPD', 'PNBE', 'DNR', 'PPTA', 'MFP', 'DDU', 'PRYJ', 'NDLS', 'CSMT', 'MAS', 'SBC', 'HWH', 'BZA', 'NGP'];
      const list = popular.map((c) => stationMap.get(c)).filter(Boolean);
      return sendJson(res, 200, { query: q, stations: list });
    }

    const scored = [];
    for (const s of stations) {
      const code = s.code.toUpperCase();
      const name = s.name.toUpperCase();
      const aliases = (s.aliases || []).map((a) => String(a).toUpperCase());

      let score = -1;
      if (code === q) score = 10000;
      else if (aliases.includes(q)) score = 9500;
      else if (code.startsWith(q)) score = 7000;
      else if (name.startsWith(q)) score = 6000;
      else if (aliases.some((a) => a.startsWith(q))) score = 5500;
      else if (name.includes(q)) score = 3000;
      else if (aliases.some((a) => a.includes(q))) score = 2500;

      if (score > 0) {
        scored.push({ s, score: score + Math.min(s.trainCount, 800) });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return sendJson(res, 200, {
      query: q,
      stations: scored.slice(0, limit).map((x) => x.s),
    });
  }

  if (p === '/api/stations/nearby') {
    const code = parsed.searchParams.get('code') || '';
    const radius = Math.min(Math.max(parseFloat(parsed.searchParams.get('radius') || '200') || 200, 10), 600);
    const minTrains = Math.max(parseInt(parsed.searchParams.get('minTrains') || '1', 10) || 1, 0);
    const origin = resolveStation(code);
    if (!origin) return sendJson(res, 404, { error: 'Station not found' });
    const nearby = getNearbyStations(origin, radius, minTrains, 80);
    return sendJson(res, 200, { origin, radiusKm: radius, count: nearby.length, stations: nearby });
  }

  if (p === '/api/routes') {
    const tStart = Date.now();
    const parseNum = (raw, fallback) => {
      if (raw === null || raw === '') return fallback;
      const n = Number(raw);
      return Number.isFinite(n) ? n : fallback;
    };
    const fromParam = parsed.searchParams.get('from') || '';
    const toParam = parsed.searchParams.get('to') || '';
    const dateParam = (parsed.searchParams.get('date') || '').trim();
    const journeyDate = /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : getDefaultJourneyDate();
    const radiusKm = Math.min(Math.max(parseNum(parsed.searchParams.get('radius'), 200), 0), 600);
    const destRadiusKm = Math.min(Math.max(parseNum(parsed.searchParams.get('destRadius'), 0), 0), 300);
    const minGapMin = Math.min(Math.max(Math.round(parseNum(parsed.searchParams.get('minGap'), 180)), 0), 1440);
    const maxGapMin = Math.min(Math.max(Math.round(parseNum(parsed.searchParams.get('maxGap'), 960)), minGapMin + 60), 2160);
    const includeTwoTrain = parsed.searchParams.get('includeTwoTrain') !== 'false';

    const originSt = resolveStation(fromParam);
    const destSt = resolveStation(toParam);
    if (!originSt) return sendJson(res, 400, { error: `Origin station "${fromParam}" not found.` });
    if (!destSt) return sendJson(res, 400, { error: `Destination station "${toParam}" not found.` });
    if (originSt.code === destSt.code) return sendJson(res, 400, { error: 'Origin and destination cannot be the same station.' });

    const straightDistKm =
      originSt.lat !== null && destSt.lat !== null
        ? Math.round(haversineKm(originSt.lat, originSt.lon, destSt.lat, destSt.lon))
        : null;

    // Build origin & dest maps: code -> distanceKm
    const fromExactMap = new Map([[originSt.code, 0]]);
    const destExactMap = new Map([[destSt.code, 0]]);

    const nearbyOrigins = radiusKm > 0 ? getNearbyStations(originSt, radiusKm, 1, 1500) : [];
    const fromAllMap = new Map([[originSt.code, 0]]);
    for (const s of nearbyOrigins) fromAllMap.set(s.code, s.distanceKm);

    const nearbyDests = destRadiusKm > 0 ? getNearbyStations(destSt, destRadiusKm, 1, 400) : [];
    const destAllMap = new Map([[destSt.code, 0]]);
    for (const s of nearbyDests) destAllMap.set(s.code, s.distanceKm);

    // 1. Exact Direct Trains (trust live API when fetched; fall back to local otherwise)
    const exactLocal = findDirectTrains(fromExactMap, destExactMap);
    getLiveBetweenStations(originSt, destSt, journeyDate).then(({ fetched: liveFetched, items: liveItems }) => {
      const exactMap = new Map();
      const liveNearby = [];
      if (!liveFetched) {
        for (const t of exactLocal) exactMap.set(t.trainNo, t);
      }
      for (const lt of liveItems) {
        if (lt.fromCode === originSt.code && lt.toCode === destSt.code) {
          exactMap.set(lt.trainNo, lt);
        } else {
          liveNearby.push(lt);
        }
      }
      const exactDirect = Array.from(exactMap.values()).sort((a, b) => a.durationMin - b.durationMin);

      // 2. Nearby Origin (and optional nearby dest) Direct Trains
      const allDirect = findDirectTrains(fromAllMap, destAllMap);
      const exactTrainNos = new Set(exactDirect.map((t) => t.trainNo));
      const nearbyMap = new Map();
      for (const t of allDirect) {
        if (!exactTrainNos.has(t.trainNo)) nearbyMap.set(t.trainNo, t);
      }
      for (const lt of liveNearby) {
        if (!exactTrainNos.has(lt.trainNo)) nearbyMap.set(lt.trainNo, lt);
      }
      const nearbyDirect = Array.from(nearbyMap.values());
      nearbyDirect.sort((a, b) => {
        if (Math.abs(a.boardingDistanceKm - b.boardingDistanceKm) > 15) {
          return a.boardingDistanceKm - b.boardingDistanceKm;
        }
        return a.durationMin - b.durationMin;
      });

      const stationSummaryMap = new Map();
      for (const t of nearbyDirect) {
        let entry = stationSummaryMap.get(t.fromCode);
        if (!entry) {
          entry = {
            code: t.fromCode,
            name: t.fromName,
            lat: t.fromLat,
            lon: t.fromLon,
            distanceKm: t.boardingDistanceKm,
            estRoadKm: t.estBoardingRoadKm,
            count: 0,
          };
          stationSummaryMap.set(t.fromCode, entry);
        }
        entry.count++;
      }
      const nearbyBoardingSummary = Array.from(stationSummaryMap.values()).sort(
        (a, b) => a.distanceKm - b.distanceKm
      );

      // 3. Two-Train Connecting Journey Plans
      let twoTrainPlans = [];
      if (includeTwoTrain) {
        twoTrainPlans = findTwoTrainPlans(originSt, destSt, fromAllMap, minGapMin, maxGapMin, 45);
      }

      return sendJson(res, 200, {
        query: {
          from: originSt,
          to: destSt,
          date: journeyDate,
          radiusKm,
          destRadiusKm,
          minGapMin,
          maxGapMin,
          straightDistKm,
        },
        liveRoutesUsed: liveItems.length > 0,
        elapsedMs: Date.now() - tStart,
        counts: {
          exactDirect: exactDirect.length,
          nearbyDirect: nearbyDirect.length,
          twoTrainPlans: twoTrainPlans.length,
          nearbyStationsScanned: nearbyOrigins.length,
        },
        exactDirect,
        nearbyDirect,
        nearbyBoardingSummary,
        twoTrainPlans,
      });
    });
    return;
  }

  if (p === '/api/live/status') {
    let cachedCount = 0;
    try {
      cachedCount = fs.readdirSync(LIVE_CACHE_DIR).filter((f) => f.endsWith('.json')).length;
    } catch (_) {}
    return sendJson(res, 200, {
      configured: Boolean(RAPIDAPI_KEY),
      host: RAPIDAPI_HOST,
      cacheTtlHours: LIVE_CACHE_TTL_MS / 3600000,
      cachedTrains: cachedCount,
      setupHint: RAPIDAPI_KEY
        ? 'Live API is active and caching schedules.'
        : 'Copy .env.example to .env and set RAPIDAPI_KEY to enable live Indian Railways sync.',
    });
  }

  if (p === '/api/stations/live-search') {
    const q = (parsed.searchParams.get('q') || '').trim();
    const limit = Math.min(Math.max(parseInt(parsed.searchParams.get('limit') || '15', 10) || 15, 1), 30);
    if (!q) return sendJson(res, 200, { query: q, stations: [] });
    if (RAPIDAPI_KEY && RAPIDAPI_HOST.includes('irctc-indian-railway-pnr-status')) {
      fetchRapidApiPath(`/autocomplete/station/${encodeURIComponent(q)}?limit=${limit}`)
        .then((apiJson) => sendJson(res, 200, { query: q, source: 'live', stations: apiJson.data || apiJson }))
        .catch(() => sendJson(res, 502, { error: 'Live station autocomplete failed' }));
      return;
    }
    return sendJson(res, 503, { error: 'Live station autocomplete requires irctc-indian-railway-pnr-status.' });
  }

  if (p === '/api/train-search') {
    const q = (parsed.searchParams.get('q') || '').trim();
    const limit = Math.min(Math.max(parseInt(parsed.searchParams.get('limit') || '15', 10) || 15, 1), 30);
    if (!q) return sendJson(res, 200, { query: q, trains: [] });
    if (RAPIDAPI_KEY && RAPIDAPI_HOST.includes('irctc-indian-railway-pnr-status')) {
      fetchRapidApiPath(`/autocomplete/train/${encodeURIComponent(q)}?limit=${limit}`)
        .then((apiJson) => sendJson(res, 200, { query: q, source: 'live', trains: apiJson.data || apiJson }))
        .catch(() => sendJson(res, 200, { query: q, source: 'local', trains: trains.filter((t) => t.no.includes(q) || t.name.toLowerCase().includes(q.toLowerCase())).slice(0, limit).map((t) => ({ trainNo: t.no, trainName: t.name })) }));
      return;
    }
    const local = trains.filter((t) => t.no.includes(q) || t.name.toLowerCase().includes(q.toLowerCase())).slice(0, limit).map((t) => ({ trainNo: t.no, trainName: t.name }));
    return sendJson(res, 200, { query: q, source: 'local', trains: local });
  }

  if (p.startsWith('/api/pnr/')) {
    const pnr = decodeURIComponent(p.slice('/api/pnr/'.length)).trim().replace(/\D/g, '');
    if (pnr.length !== 10) return sendJson(res, 400, { error: 'Please enter a valid 10-digit PNR number.' });
    if (!RAPIDAPI_KEY) return sendJson(res, 503, { error: 'Live API key not configured.' });

    const apiPath = `/getPNRStatus/${encodeURIComponent(pnr)}`;
    fetchRapidApiPath(apiPath)
      .then((apiJson) => sendJson(res, 200, { pnr, source: 'live', data: apiJson.data || apiJson }))
      .catch((err) => sendJson(res, 502, { error: err.message || 'PNR lookup failed' }));
    return;
  }

  if (p === '/api/fare') {
    const fromCode = (parsed.searchParams.get('from') || '').trim().toUpperCase();
    const toCode = (parsed.searchParams.get('to') || '').trim().toUpperCase();
    const cls = (parsed.searchParams.get('class') || '3A').trim().toUpperCase();
    const quota = (parsed.searchParams.get('quota') || 'GN').trim().toUpperCase();
    const adults = Math.max(1, parseInt(parsed.searchParams.get('adults') || '1', 10) || 1);
    const children = Math.max(0, parseInt(parsed.searchParams.get('children') || '0', 10) || 0);
    if (!fromCode || !toCode) return sendJson(res, 400, { error: 'from and to station codes are required.' });
    if (!RAPIDAPI_KEY) return sendJson(res, 503, { error: 'Live API key not configured.' });

    const cacheKey = `fare_${fromCode}_${toCode}_${cls}_${quota}`;
    const cached = readLiveCache(cacheKey);
    if (cached) return sendJson(res, 200, { ...cached, source: 'live-cache' });

    const apiPath = `/fare?adults=${adults}&from=${encodeURIComponent(fromCode)}&to=${encodeURIComponent(toCode)}&class=${encodeURIComponent(cls)}&children=${children}&quota=${encodeURIComponent(quota)}`;
    fetchRapidApiPath(apiPath)
      .then((apiJson) => {
        const entry = writeLiveCache(cacheKey, { from: fromCode, to: toCode, class: cls, quota, source: 'live', data: apiJson.data || apiJson });
        sendJson(res, 200, entry);
      })
      .catch((err) => sendJson(res, 502, { error: err.message || 'Fare fetch failed' }));
    return;
  }

  if (p.startsWith('/api/live-status/')) {
    const tno = decodeURIComponent(p.slice('/api/live-status/'.length)).trim();
    if (!RAPIDAPI_KEY) return sendJson(res, 503, { error: 'Live API key not configured.' });
    const cacheKey = `live_status_${tno}`;
    const cached = readLiveCache(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < 5 * 60 * 1000) {
      return sendJson(res, 200, { ...cached, source: 'live-cache' });
    }
    const apiPath = `/live-train/${encodeURIComponent(tno)}/status`;
    fetchRapidApiPath(apiPath)
      .then((apiJson) => {
        const entry = writeLiveCache(cacheKey, { trainNo: tno, source: 'live', data: apiJson.data || apiJson });
        sendJson(res, 200, entry);
      })
      .catch((err) => sendJson(res, 502, { error: err.message || 'Live status fetch failed' }));
    return;
  }

  if (p.startsWith('/api/live/train/')) {
    const tno = decodeURIComponent(p.slice('/api/live/train/'.length)).trim();
    const cached = readLiveCache(tno);
    if (cached) {
      return sendJson(res, 200, { ...cached, source: 'live-cache' });
    }
    if (!RAPIDAPI_KEY) {
      return sendJson(res, 503, {
        error: 'Live API key not configured.',
        setupHint: 'Copy .env.example to .env, add RAPIDAPI_KEY, and restart server.',
      });
    }
    fetchRapidApiTrainSchedule(tno)
      .then((apiJson) => {
        const normalized = normalizeLiveSchedule(tno, apiJson);
        if (!normalized) {
          return sendJson(res, 404, { error: `No live schedule returned for train ${tno}` });
        }
        const saved = writeLiveCache(tno, normalized);
        sendJson(res, 200, saved);
      })
      .catch((err) => sendJson(res, 502, { error: err.message || 'Live API fetch failed' }));
    return;
  }

  if (p.startsWith('/api/train/')) {
    const tno = decodeURIComponent(p.slice('/api/train/'.length)).trim();
    const cachedLive = readLiveCache(tno);
    if (cachedLive) {
      return sendJson(res, 200, { ...cachedLive, source: 'live-cache' });
    }
    const sendLocalFallback = () => {
      const train = trains.find((t) => t.no === tno);
      if (!train) return sendJson(res, 404, { error: `Train ${tno} not found` });
      const stops = train.stops.map(([code, arrAbs, depAbs], idx) => {
        const st = stationMap.get(code);
        return {
          seq: idx + 1,
          code,
          name: st ? st.name : code,
          lat: st ? st.lat : null,
          lon: st ? st.lon : null,
          arrival: idx === 0 ? 'Source' : fmtHM(arrAbs),
          departure: idx === train.stops.length - 1 ? 'Dest' : fmtHM(depAbs),
          haltMin: idx === 0 || idx === train.stops.length - 1 ? 0 : Math.max(0, depAbs - arrAbs),
          day: Math.floor(arrAbs / 1440) + 1,
        };
      });
      return sendJson(res, 200, {
        trainNo: train.no,
        trainName: train.name,
        trainType: train.type,
        days: train.days,
        updated: train.updated,
        source: 'local',
        totalStops: stops.length,
        stops,
      });
    };

    if (RAPIDAPI_KEY) {
      fetchRapidApiTrainSchedule(tno)
        .then((apiJson) => {
          const normalized = normalizeLiveSchedule(tno, apiJson);
          if (!normalized) return sendLocalFallback();
          const saved = writeLiveCache(tno, normalized);
          sendJson(res, 200, saved);
        })
        .catch(() => sendLocalFallback());
      return;
    }

    return sendLocalFallback();
  }

  // Static files
  serveStatic(p, res);
});

server.listen(PORT, () => {
  console.log(`RouteFlex server running at http://localhost:${PORT}`);
});
