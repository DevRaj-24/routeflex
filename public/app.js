(() => {
  'use strict';

  const state = {
    fromCode: 'HJP',
    toCode: 'KPD',
    activeTab: 'nearby',
    nearbyStationFilter: 'ALL',
    dayFilter: 'ALL',
    festivalMode: false,
    twoTrainSort: 'fastest',
    lastData: null,
    selectedCardId: null,
    map: null,
    mapLayers: null,
    highlightLayer: null,
  };

  const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function resolveDayCode(filterVal) {
    if (!filterVal || filterVal === 'ALL') return null;
    if (filterVal === 'TODAY') return WEEKDAYS[new Date().getDay()];
    if (filterVal === 'TOMORROW') return WEEKDAYS[(new Date().getDay() + 1) % 7];
    return filterVal;
  }

  function trainRunsOnDay(daysStr, targetDay) {
    if (!targetDay) return true;
    const d = String(daysStr || '').trim();
    if (!d || /check\s*irctc|see\s*irctc/i.test(d)) return true; // Unknown run days: keep visible
    if (/daily/i.test(d)) return true;
    if (/^except\s+/i.test(d)) return !d.toLowerCase().includes(targetDay.toLowerCase());
    return d.toLowerCase().includes(targetDay.toLowerCase());
  }

  function buildBookUrl(fromCode, toCode) {
    return 'https://www.irctc.co.in/nget/train-search';
  }

  function buildLiveUrl(trainNo) {
    return 'https://enquiry.indianrail.gov.in/mntes/';
  }

  function buildWhatsAppUrl(text) {
    return `https://wa.me/?text=${encodeURIComponent(text)}`;
  }

  function shareDirectText(t) {
    const pageUrl = `${window.location.origin}/?from=${encodeURIComponent(t.fromCode)}&to=${encodeURIComponent(t.toCode)}`;
    return `Train Plan via RouteFlex\n${t.trainNo} - ${t.trainName}\n${t.fromCode} (${t.depTime}) -> ${t.toCode} (${t.arrTime}${t.dayDiff > 0 ? ' +' + t.dayDiff + 'd' : ''})\nDuration: ${t.durationText} | Runs: ${t.days || 'Check IRCTC'}\n\nOpen on RouteFlex: ${pageUrl}`;
  }

  function shareTwoTrainText(p) {
    const pageUrl = `${window.location.origin}/?from=${encodeURIComponent(p.leg1.fromCode)}&to=${encodeURIComponent(p.leg2.toCode)}`;
    return `2-Train Plan via RouteFlex (Via ${p.hubCode})\n\n1) ${p.leg1.trainNo} ${p.leg1.trainName}\n   ${p.leg1.fromCode} ${p.leg1.depTime} -> ${p.leg1.toCode} ${p.leg1.arrTime} (${p.leg1.durationText})\n\nTransfer at ${p.hubName} (${p.hubCode})\nGap: ${p.gapText} [${p.safety.label}]\n\n2) ${p.leg2.trainNo} ${p.leg2.trainName}\n   ${p.leg2.fromCode} ${p.leg2.depTime} -> ${p.leg2.toCode} ${p.leg2.arrTime} (${p.leg2.durationText})\n\nTotal Time: ${p.totalDurationText}\nOpen on RouteFlex: ${pageUrl}`;
  }

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function fmtGapLabel(mins) {
    const h = mins / 60;
    const label = h >= 1 ? `${Number.isInteger(h) ? h : h.toFixed(1)} hr${h === 1 ? '' : 's'}` : `${mins}m`;
    if (mins >= 360) return { text: `${label} (Delay-Proof)`, cls: 'ultra' };
    if (mins >= 240) return { text: `${label} (Safe)`, cls: 'safe' };
    if (mins >= 120) return { text: `${label} (Moderate)`, cls: 'moderate' };
    return { text: `${label} (Tight)`, cls: 'tight' };
  }

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // -------------------------------------------------------------------------
  // Load dataset metadata
  // -------------------------------------------------------------------------
  async function loadMeta() {
    try {
      const res = await fetch('/api/meta');
      if (!res.ok) return;
      const meta = await res.json();
      const sCount = Number(meta.totalStations || 0).toLocaleString('en-IN');
      const tCount = Number(meta.totalTrains || 0).toLocaleString('en-IN');
      $('statStations').textContent = sCount;
      $('statTrains').textContent = tCount;
      $('footerStats').textContent = `${sCount} stations · ${tCount} trains · ${Number(meta.totalStops || 0).toLocaleString('en-IN')} stops`;
    } catch (_) {}
  }

  // -------------------------------------------------------------------------
  // Station Autocomplete
  // -------------------------------------------------------------------------
  function setupAutocomplete(inputId, dropdownId, badgeId, side) {
    const input = $(inputId);
    const dd = $(dropdownId);
    const badge = $(badgeId);
    let timer = null;

    async function fetchAndRender(q) {
      try {
        const res = await fetch(`/api/stations/search?q=${encodeURIComponent(q)}&limit=10`);
        const data = await res.json();
        const items = data.stations || [];
        if (!items.length) {
          dd.innerHTML = `<div class="dd-item"><span class="dd-sub">No station matched "${escapeHtml(q)}"</span></div>`;
        } else {
          dd.innerHTML = items
            .map(
              (s) => `
              <div class="dd-item" data-code="${escapeHtml(s.code)}" data-name="${escapeHtml(s.name)}">
                <div class="dd-left">
                  <span class="dd-code">${escapeHtml(s.code)}</span>
                  <div style="min-width:0">
                    <div class="dd-name">${escapeHtml(s.name)}</div>
                    <div class="dd-sub">${escapeHtml([s.state, s.zone].filter(Boolean).join(' · ') || 'Indian Railways')}</div>
                  </div>
                </div>
                <span class="dd-trains">${s.trainCount ? `${s.trainCount} trains` : ''}</span>
              </div>`
            )
            .join('');
        }
        dd.classList.add('open');
      } catch (_) {}
    }

    input.addEventListener('focus', () => {
      input.select();
      fetchAndRender('');
    });

    input.addEventListener('input', () => {
      clearTimeout(timer);
      const val = input.value.trim();
      timer = setTimeout(() => fetchAndRender(val), 150);
    });

    dd.addEventListener('mousedown', (e) => {
      const item = e.target.closest('.dd-item[data-code]');
      if (!item) return;
      e.preventDefault();
      const code = item.dataset.code;
      const name = item.dataset.name;
      if (side === 'from') state.fromCode = code;
      else state.toCode = code;
      input.value = `${code} — ${name}`;
      badge.textContent = code;
      dd.classList.remove('open');
    });

    input.addEventListener('blur', () => {
      setTimeout(() => dd.classList.remove('open'), 150);
    });
  }

  // -------------------------------------------------------------------------
  // Sliders & Preset Chips
  // -------------------------------------------------------------------------
  function syncRadiusUI(val) {
    const num = parseInt(val, 10);
    $('radiusSlider').value = num;
    $('radiusVal').textContent = num === 0 ? 'Exact only' : `${num} km`;
    document.querySelectorAll('.preset-chips[data-target="radius"] button').forEach((btn) => {
      btn.classList.toggle('active', parseInt(btn.dataset.val, 10) === num);
    });
  }

  function syncGapUI(val) {
    const num = parseInt(val, 10);
    $('gapSlider').value = num;
    const info = fmtGapLabel(num);
    const el = $('gapVal');
    el.textContent = info.text;
    el.className = `slider-val gap-badge ${info.cls}`;
    document.querySelectorAll('.preset-chips[data-target="gap"] button').forEach((btn) => {
      btn.classList.toggle('active', parseInt(btn.dataset.val, 10) === num);
    });
  }

  // -------------------------------------------------------------------------
  // Leaflet Map
  // -------------------------------------------------------------------------
  function initMap() {
    if (typeof L === 'undefined') {
      $('routeMap').innerHTML = `<div style="padding:28px;text-align:center;color:#526077;font-size:0.86rem;">Map tiles require internet access. All routing &amp; nearby distance calculations work 100% locally.</div>`;
      return;
    }
    if (state.map) return;
    state.map = L.map('routeMap', { scrollWheelZoom: false }).setView([22.5, 81.5], 5);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      maxZoom: 18,
    }).addTo(state.map);
    state.mapLayers = L.layerGroup().addTo(state.map);
    state.highlightLayer = L.layerGroup().addTo(state.map);
  }

  function renderBaseMap(data) {
    if (!state.map || !data) return;
    state.mapLayers.clearLayers();
    state.highlightLayer.clearLayers();

    const { from, to, radiusKm, destRadiusKm } = data.query;
    const boundsPts = [];

    if (from.lat !== null && from.lon !== null) {
      boundsPts.push([from.lat, from.lon]);
      if (radiusKm > 0) {
        L.circle([from.lat, from.lon], {
          radius: radiusKm * 1000,
          color: '#2563eb',
          weight: 1.5,
          dashArray: '6 5',
          fillColor: '#3b82f6',
          fillOpacity: 0.09,
        }).addTo(state.mapLayers);
      }
      L.circleMarker([from.lat, from.lon], {
        radius: 8,
        color: '#fff',
        weight: 2.5,
        fillColor: '#2563eb',
        fillOpacity: 1,
      })
        .bindPopup(`<strong>${escapeHtml(from.code)}</strong> — ${escapeHtml(from.name)}<br><small>Origin Station</small>`)
        .addTo(state.mapLayers);
    }

    if (to.lat !== null && to.lon !== null) {
      boundsPts.push([to.lat, to.lon]);
      if (destRadiusKm > 0) {
        L.circle([to.lat, to.lon], {
          radius: destRadiusKm * 1000,
          color: '#059669',
          weight: 1.5,
          dashArray: '6 5',
          fillColor: '#10b981',
          fillOpacity: 0.09,
        }).addTo(state.mapLayers);
      }
      L.circleMarker([to.lat, to.lon], {
        radius: 8,
        color: '#fff',
        weight: 2.5,
        fillColor: '#059669',
        fillOpacity: 1,
      })
        .bindPopup(`<strong>${escapeHtml(to.code)}</strong> — ${escapeHtml(to.name)}<br><small>Destination Station</small>`)
        .addTo(state.mapLayers);
    }

    // Plot nearby boarding stations that have direct trains
    for (const s of data.nearbyBoardingSummary || []) {
      if (s.lat === null || s.lon === null) continue;
      L.circleMarker([s.lat, s.lon], {
        radius: 5.5,
        color: '#fff',
        weight: 1.5,
        fillColor: '#f59e0b',
        fillOpacity: 0.95,
      })
        .bindPopup(`<strong>${escapeHtml(s.code)}</strong> — ${escapeHtml(s.name)}<br><small>${s.distanceKm} km from ${escapeHtml(from.code)} · ${s.count} direct train(s)</small>`)
        .addTo(state.mapLayers);
    }

    if (boundsPts.length >= 2) {
      state.map.fitBounds(boundsPts, { padding: [36, 36], maxZoom: 9 });
    } else if (boundsPts.length === 1) {
      state.map.setView(boundsPts[0], 7);
    }
    $('mapSubtitle').textContent = `Showing ${radiusKm} km radius around ${from.code} → ${to.code}`;
  }

  function highlightDirectRoute(t) {
    if (!state.map || !t) return;
    state.highlightLayer.clearLayers();
    const { from } = state.lastData.query;
    const pts = [];
    if (t.fromLat !== null && t.fromLon !== null && t.toLat !== null && t.toLon !== null) {
      // Draw dashed connector from origin to nearby boarding station if not exact
      if (!t.isExactOrigin && from.lat !== null) {
        L.polyline(
          [
            [from.lat, from.lon],
            [t.fromLat, t.fromLon],
          ],
          { color: '#f59e0b', weight: 2.5, dashArray: '5 6' }
        ).addTo(state.highlightLayer);
        pts.push([from.lat, from.lon]);
      }
      L.polyline(
        [
          [t.fromLat, t.fromLon],
          [t.toLat, t.toLon],
        ],
        { color: '#2563eb', weight: 3.5, opacity: 0.9 }
      ).addTo(state.highlightLayer);
      pts.push([t.fromLat, t.fromLon], [t.toLat, t.toLon]);
      state.map.fitBounds(pts, { padding: [42, 42] });
      $('mapSubtitle').textContent = `${t.trainNo} ${t.trainName} (${t.fromCode} → ${t.toCode})`;
    }
  }

  function highlightTwoTrainPlan(p) {
    if (!state.map || !p) return;
    state.highlightLayer.clearLayers();
    const { from } = state.lastData.query;
    const pts = [];
    const l1 = p.leg1;
    const l2 = p.leg2;
    if (l1.fromLat !== null && p.hubLat !== null && l2.toLat !== null) {
      if (!p.isExactOrigin && from.lat !== null) {
        L.polyline(
          [
            [from.lat, from.lon],
            [l1.fromLat, l1.fromLon],
          ],
          { color: '#f59e0b', weight: 2.5, dashArray: '5 6' }
        ).addTo(state.highlightLayer);
        pts.push([from.lat, from.lon]);
      }
      L.polyline(
        [
          [l1.fromLat, l1.fromLon],
          [p.hubLat, p.hubLon],
        ],
        { color: '#2563eb', weight: 3.5, opacity: 0.9 }
      ).addTo(state.highlightLayer);
      L.polyline(
        [
          [p.hubLat, p.hubLon],
          [l2.toLat, l2.toLon],
        ],
        { color: '#059669', weight: 3.5, opacity: 0.9, dashArray: '8 5' }
      ).addTo(state.highlightLayer);
      L.circleMarker([p.hubLat, p.hubLon], {
        radius: 8,
        color: '#fff',
        weight: 2.5,
        fillColor: '#7c3aed',
        fillOpacity: 1,
      })
        .bindPopup(`<strong>Transfer Hub: ${escapeHtml(p.hubCode)}</strong><br>${escapeHtml(p.hubName)}<br><small>Layover gap: ${escapeHtml(p.gapText)} (${escapeHtml(p.safety.label)})</small>`)
        .addTo(state.highlightLayer);
      pts.push([l1.fromLat, l1.fromLon], [p.hubLat, p.hubLon], [l2.toLat, l2.toLon]);
      state.map.fitBounds(pts, { padding: [44, 44] });
      $('mapSubtitle').textContent = `2-Train via ${p.hubCode} (${p.gapText} buffer)`;
    }
  }

  // -------------------------------------------------------------------------
  // Render Cards & Tabs
  // -------------------------------------------------------------------------
  function renderDirectCard(t, isNearby) {
    const dayTag = t.dayDiff > 0 ? `<span class="tl-day">+${t.dayDiff}d</span>` : '';
    const originTag = t.isExactOrigin
      ? `<span class="dist-tag">Direct from ${escapeHtml(t.fromCode)}</span>`
      : `<span class="dist-tag nearby">Board ${t.boardingDistanceKm} km away · ~${t.estBoardingRoadKm} km road</span>`;
    const destExtra = !t.isExactDest
      ? ` · Alight at <strong>${escapeHtml(t.toCode)}</strong> (${t.destDistanceKm} km from target)`
      : '';
    const updatedTag = t.updated ? `<span class="train-type-badge UPDATED">Updated</span>` : '';
    const cardId = `direct-${t.trainNo}-${t.fromCode}`;
    const selected = state.selectedCardId === cardId ? 'selected' : '';

    return `
      <article class="route-card ${selected}" data-card-id="${escapeHtml(cardId)}" data-kind="direct" data-train-no="${escapeHtml(t.trainNo)}" data-from="${escapeHtml(t.fromCode)}">
        <div class="card-top">
          <div class="train-title-row">
            <span class="train-no">${escapeHtml(t.trainNo)}</span>
            <span class="train-name">${escapeHtml(t.trainName)}</span>
            <span class="train-type-badge ${escapeHtml(t.trainType)}">${escapeHtml(t.trainType)}</span>
            ${updatedTag}
          </div>
          ${originTag}
        </div>
        <div class="timeline">
          <div class="tl-point">
            <div class="tl-time">${escapeHtml(t.depTime)}</div>
            <div class="tl-st"><code>${escapeHtml(t.fromCode)}</code> ${escapeHtml(t.fromName)}</div>
          </div>
          <div class="tl-mid">
            <div class="tl-dur">${escapeHtml(t.durationText)}</div>
            <div class="tl-line"></div>
            <div class="tl-meta">${t.halts} halts${t.estDistanceKm ? ` · ~${t.estDistanceKm} km` : ''}</div>
          </div>
          <div class="tl-point end">
            <div class="tl-time">${escapeHtml(t.arrTime)}${dayTag}</div>
            <div class="tl-st"><code>${escapeHtml(t.toCode)}</code> ${escapeHtml(t.toName)}</div>
          </div>
        </div>
        <div class="card-foot">
          <span>Runs: <strong>${escapeHtml(t.days || 'Check IRCTC')}</strong>${destExtra}</span>
          <div class="card-actions">
            <a class="action-btn wa" href="${escapeHtml(buildWhatsAppUrl(shareDirectText(t)))}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">WhatsApp</a>
            <a class="action-btn live" href="${escapeHtml(buildLiveUrl(t.trainNo))}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">Check Live</a>
            <a class="action-btn book" href="${escapeHtml(buildBookUrl(t.fromCode, t.toCode))}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">Check Seats</a>
            <button type="button" class="link-btn" data-timetable="${escapeHtml(t.trainNo)}" data-hl="${escapeHtml(t.fromCode)},${escapeHtml(t.toCode)}">Timetable</button>
          </div>
        </div>
      </article>
    `;
  }

  function renderTwoTrainCard(p) {
    const selected = state.selectedCardId === p.id ? 'selected' : '';
    const originNote = p.isExactOrigin
      ? `<span class="dist-tag">Starts at ${escapeHtml(p.boardingCode)}</span>`
      : `<span class="dist-tag nearby">Board at ${escapeHtml(p.boardingCode)} (${p.boardingDistanceKm} km away)</span>`;

    const l1 = p.leg1;
    const l2 = p.leg2;
    const l1Day = l1.dayDiff > 0 ? `<span class="tl-day">+${l1.dayDiff}d</span>` : '';
    const l2Day = l2.dayDiff > 0 ? `<span class="tl-day">+${l2.dayDiff}d</span>` : '';

    return `
      <article class="route-card ${selected}" data-card-id="${escapeHtml(p.id)}" data-kind="twotrain">
        <div class="card-top">
          <div class="train-title-row">
            <span class="train-no" style="background:#ede9fe;color:#5b21b6">Via ${escapeHtml(p.hubCode)}</span>
            <span class="train-name">Total ${escapeHtml(p.totalDurationText)}</span>
            <span class="train-type-badge" style="background:#f1f5f9;color:#334155">Rail time ${escapeHtml(p.travelDurationText)}</span>
          </div>
          ${originNote}
        </div>

        <div class="leg-block">
          <div class="leg-head">
            <div class="train-title-row">
              <span class="train-no">${escapeHtml(l1.trainNo)}</span>
              <strong style="font-size:0.88rem">${escapeHtml(l1.trainName)}</strong>
              <span class="train-type-badge ${escapeHtml(l1.trainType)}">${escapeHtml(l1.trainType)}</span>
            </div>
            <button type="button" class="link-btn" data-timetable="${escapeHtml(l1.trainNo)}" data-hl="${escapeHtml(l1.fromCode)},${escapeHtml(l1.toCode)}">Timetable</button>
          </div>
          <div class="timeline">
            <div class="tl-point">
              <div class="tl-time" style="font-size:1.05rem">${escapeHtml(l1.depTime)}</div>
              <div class="tl-st"><code>${escapeHtml(l1.fromCode)}</code> ${escapeHtml(l1.fromName)}</div>
            </div>
            <div class="tl-mid">
              <div class="tl-dur">${escapeHtml(l1.durationText)}</div>
              <div class="tl-line"></div>
              <div class="tl-meta">${l1.halts} halts</div>
            </div>
            <div class="tl-point end">
              <div class="tl-time" style="font-size:1.05rem">${escapeHtml(l1.arrTime)}${l1Day}</div>
              <div class="tl-st"><code>${escapeHtml(l1.toCode)}</code> ${escapeHtml(l1.toName)}</div>
            </div>
          </div>
        </div>

        <div class="layover-bar ${escapeHtml(p.safety.key)}">
          <span>⏱ Transfer at <strong>${escapeHtml(p.hubName)} (${escapeHtml(p.hubCode)})</strong> · Compulsory gap: <strong>${escapeHtml(p.gapText)}</strong></span>
          <span class="safety-pill">${escapeHtml(p.safety.label)}</span>
        </div>

        <div class="leg-block">
          <div class="leg-head">
            <div class="train-title-row">
              <span class="train-no">${escapeHtml(l2.trainNo)}</span>
              <strong style="font-size:0.88rem">${escapeHtml(l2.trainName)}</strong>
              <span class="train-type-badge ${escapeHtml(l2.trainType)}">${escapeHtml(l2.trainType)}</span>
            </div>
            <button type="button" class="link-btn" data-timetable="${escapeHtml(l2.trainNo)}" data-hl="${escapeHtml(l2.fromCode)},${escapeHtml(l2.toCode)}">Timetable</button>
          </div>
          <div class="timeline">
            <div class="tl-point">
              <div class="tl-time" style="font-size:1.05rem">${escapeHtml(l2.depTime)}</div>
              <div class="tl-st"><code>${escapeHtml(l2.fromCode)}</code> ${escapeHtml(l2.fromName)}</div>
            </div>
            <div class="tl-mid">
              <div class="tl-dur">${escapeHtml(l2.durationText)}</div>
              <div class="tl-line"></div>
              <div class="tl-meta">${l2.halts} halts</div>
            </div>
            <div class="tl-point end">
              <div class="tl-time" style="font-size:1.05rem">${escapeHtml(l2.arrTime)}${l2Day}</div>
              <div class="tl-st"><code>${escapeHtml(l2.toCode)}</code> ${escapeHtml(l2.toName)}</div>
            </div>
          </div>
        </div>

        <div class="card-foot">
          <span>Est. total rail distance: <strong>${p.estTotalDistanceKm ? `~${p.estTotalDistanceKm} km` : '—'}</strong> · Hub: ${p.hubTrainCount} trains</span>
          <div class="card-actions">
            <a class="action-btn wa" href="${escapeHtml(buildWhatsAppUrl(shareTwoTrainText(p)))}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">Share on WhatsApp</a>
            <a class="action-btn book" href="${escapeHtml(buildBookUrl(l1.fromCode, l1.toCode))}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">Book Leg 1</a>
            <a class="action-btn book" href="${escapeHtml(buildBookUrl(l2.fromCode, l2.toCode))}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">Book Leg 2</a>
          </div>
        </div>
      </article>
    `;
  }

  function renderActiveTab() {
    const data = state.lastData;
    if (!data) return;

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === state.activeTab);
    });

    const filterBar = $('filterBar');
    const list = $('cardsList');
    const targetDay = resolveDayCode(state.dayFilter);
    const festivalNote = state.festivalMode
      ? `<div class="festival-banner">🎉 Waitlisted / Festival Mode active — searching 300 km around both stations with a 6 hr delay-proof gap for better seat chances.</div>`
      : '';

    if (state.activeTab === 'exact') {
      filterBar.innerHTML = '';
      const exactList = data.exactDirect.filter((t) => trainRunsOnDay(t.days, targetDay));
      if (!exactList.length) {
        list.innerHTML = `${festivalNote}
          <div class="empty-state">
            <h3>No exact direct trains from ${escapeHtml(data.query.from.code)} to ${escapeHtml(data.query.to.code)}${targetDay ? ` on ${targetDay}` : ''}</h3>
            <p>Check <strong>Nearby Direct</strong> (${data.counts.nearbyDirect} found within ${data.query.radiusKm} km) or <strong>2-Train Plans</strong> (${data.counts.twoTrainPlans} delay-safe connections).</p>
            <button type="button" class="link-btn" onclick="window.__switchTab('nearby')">See Nearby Direct Trains</button>
          </div>`;
        return;
      }
      list.innerHTML = festivalNote + exactList.map((t) => renderDirectCard(t, false)).join('');
    } else if (state.activeTab === 'nearby') {
      const summary = data.nearbyBoardingSummary || [];
      if (summary.length) {
        filterBar.innerHTML =
          `<button type="button" class="filter-chip ${state.nearbyStationFilter === 'ALL' ? 'active' : ''}" data-st="ALL">All Nearby (${data.nearbyDirect.length})</button>` +
          summary
            .slice(0, 8)
            .map(
              (s) =>
                `<button type="button" class="filter-chip ${state.nearbyStationFilter === s.code ? 'active' : ''}" data-st="${escapeHtml(s.code)}">${escapeHtml(s.code)} · ${s.distanceKm} km (${s.count})</button>`
            )
            .join('');
      } else {
        filterBar.innerHTML = '';
      }

      const filtered = (
        state.nearbyStationFilter === 'ALL'
          ? data.nearbyDirect
          : data.nearbyDirect.filter((t) => t.fromCode === state.nearbyStationFilter)
      ).filter((t) => trainRunsOnDay(t.days, targetDay));

      if (!filtered.length) {
        list.innerHTML = `${festivalNote}
          <div class="empty-state">
            <h3>No nearby direct trains within ${data.query.radiusKm} km${targetDay ? ` on ${targetDay}` : ''}</h3>
            <p>Try increasing your search radius slider (e.g., 300 km), switch travel day to Any Day, or check <strong>2-Train Plans</strong>.</p>
            <button type="button" class="link-btn" onclick="window.__switchTab('twotrain')">View 2-Train Plans (${data.counts.twoTrainPlans})</button>
          </div>`;
        return;
      }
      list.innerHTML = festivalNote + filtered.map((t) => renderDirectCard(t, true)).join('');
    } else {
      // twoTrain
      filterBar.innerHTML = `
        <span style="font-size:0.8rem;color:#526077;font-weight:600">Minimum gap enforced: <strong>${Math.round(data.query.minGapMin / 60 * 10) / 10} hrs</strong></span>
        <select class="sort-select" id="twoTrainSortSelect">
          <option value="fastest" ${state.twoTrainSort === 'fastest' ? 'selected' : ''}>Sort: Fastest Total Time</option>
          <option value="safest" ${state.twoTrainSort === 'safest' ? 'selected' : ''}>Sort: Largest Safety Gap</option>
          <option value="shortestTravel" ${state.twoTrainSort === 'shortestTravel' ? 'selected' : ''}>Sort: Shortest Rail Time</option>
        </select>
      `;

      const plans = [...data.twoTrainPlans].filter(
        (p) => trainRunsOnDay(p.leg1.days, targetDay) && trainRunsOnDay(p.leg2.days, targetDay)
      );
      if (state.twoTrainSort === 'safest') {
        plans.sort((a, b) => b.gapMin - a.gapMin || a.totalDurationMin - b.totalDurationMin);
      } else if (state.twoTrainSort === 'shortestTravel') {
        plans.sort((a, b) => a.travelDurationMin - b.travelDurationMin);
      } else {
        plans.sort((a, b) => a.totalDurationMin - b.totalDurationMin);
      }

      if (!plans.length) {
        list.innerHTML = `${festivalNote}
          <div class="empty-state">
            <h3>No 2-train plans matched your compulsory gap settings</h3>
            <p>Try lowering the minimum gap or increasing the maximum layover dropdown (e.g. 24 hrs).</p>
          </div>`;
        return;
      }
      list.innerHTML = festivalNote + plans.map((p) => renderTwoTrainCard(p)).join('');
    }
  }

  window.__switchTab = (tab) => {
    state.activeTab = tab;
    renderActiveTab();
  };

  // -------------------------------------------------------------------------
  // Timetable Modal
  // -------------------------------------------------------------------------
  async function openTimetable(trainNo, highlightCodes) {
    const modal = $('timetableModal');
    const hlSet = new Set((highlightCodes || '').split(',').filter(Boolean));
    modal.classList.remove('hidden');
    $('modalTitle').textContent = `Loading Train ${trainNo}…`;
    $('modalMeta').textContent = '';
    $('modalBody').innerHTML = `<div class="loading-banner" style="box-shadow:none;border:0"><div class="spinner"></div><span>Fetching full stop schedule…</span></div>`;

    try {
      const res = await fetch(`/api/train/${encodeURIComponent(trainNo)}`);
      const t = await res.json();
      if (!res.ok) throw new Error(t.error || 'Failed to load timetable');
      $('modalType').textContent = t.trainType || 'EXP';
      $('modalTitle').textContent = `${t.trainNo} — ${t.trainName}`;
      $('modalMeta').textContent = `${t.totalStops} scheduled stops · Runs: ${t.days || 'Check IRCTC'}`;
      $('modalBody').innerHTML = `
        <table class="tt-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Station</th>
              <th>Arr</th>
              <th>Dep</th>
              <th>Halt</th>
              <th>Day</th>
            </tr>
          </thead>
          <tbody>
            ${t.stops
              .map(
                (s) => `
              <tr class="${hlSet.has(s.code) ? 'hl' : ''}">
                <td>${s.seq}</td>
                <td><strong>${escapeHtml(s.code)}</strong> ${escapeHtml(s.name)}</td>
                <td>${escapeHtml(s.arrival)}</td>
                <td>${escapeHtml(s.departure)}</td>
                <td>${s.haltMin > 0 ? `${s.haltMin}m` : '—'}</td>
                <td>Day ${s.day}</td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      `;
    } catch (err) {
      $('modalBody').innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
    }
  }

  // -------------------------------------------------------------------------
  // Main Search
  // -------------------------------------------------------------------------
  async function runSearch() {
    // Allow users to type a station code manually (e.g. "PNBE") without clicking the dropdown
    const rawFrom = $('fromInput').value.trim();
    const rawTo = $('toInput').value.trim();
    const fromToken = rawFrom.split(/[—\-]/)[0].trim().toUpperCase();
    const toToken = rawTo.split(/[—\-]/)[0].trim().toUpperCase();
    if (/^[A-Z]{1,6}$/.test(fromToken) && fromToken !== state.fromCode) {
      state.fromCode = fromToken;
      $('fromBadge').textContent = fromToken;
    }
    if (/^[A-Z]{1,6}$/.test(toToken) && toToken !== state.toCode) {
      state.toCode = toToken;
      $('toBadge').textContent = toToken;
    }

    const radius = parseInt($('radiusSlider').value, 10) || 0;
    const minGap = parseInt($('gapSlider').value, 10) || 0;
    const maxGap = parseInt($('maxGapSelect').value, 10) || 960;
    const dateVal = ($('dateInput') && $('dateInput').value) ? $('dateInput').value : '';
    const destMode = $('destRadiusSelect') ? $('destRadiusSelect').value : 'same';
    const destRadius = $('destRadiusToggle').checked
      ? (destMode === 'same' ? radius : (parseInt(destMode, 10) || 100))
      : 0;

    $('loadingBanner').classList.remove('hidden');
    $('errorBanner').classList.add('hidden');
    $('summaryBar').classList.add('hidden');
    $('resultsGrid').classList.add('hidden');

    try {
      const url = `/api/routes?from=${encodeURIComponent(state.fromCode)}&to=${encodeURIComponent(state.toCode)}&date=${encodeURIComponent(dateVal)}&radius=${radius}&destRadius=${destRadius}&minGap=${minGap}&maxGap=${maxGap}&includeTwoTrain=true`;
      const res = await fetch(url);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Search failed');

      state.lastData = data;
      state.nearbyStationFilter = 'ALL';
      state.selectedCardId = null;

      // Update header summary
      $('summaryRoute').innerHTML = `
        <span>${escapeHtml(data.query.from.name)} (${escapeHtml(data.query.from.code)})</span>
        <span class="arrow">→</span>
        <span>${escapeHtml(data.query.to.name)} (${escapeHtml(data.query.to.code)})</span>
      `;
      $('summarySub').textContent = `Air distance: ~${data.query.straightDistKm ?? '—'} km · Scanned ${data.counts.nearbyStationsScanned} stations within ${radius} km · Min transfer gap: ${Math.round(minGap / 60 * 10) / 10} hrs · Found in ${data.elapsedMs}ms`;

      $('countExact').textContent = data.counts.exactDirect;
      $('countNearby').textContent = data.counts.nearbyDirect;
      $('countTwoTrain').textContent = data.counts.twoTrainPlans;

      $('tabExactCount').textContent = data.counts.exactDirect;
      $('tabNearbyCount').textContent = data.counts.nearbyDirect;
      $('tabTwoTrainCount').textContent = data.counts.twoTrainPlans;

      // Smart default tab selection
      if (data.counts.nearbyDirect > 0) state.activeTab = 'nearby';
      else if (data.counts.exactDirect > 0) state.activeTab = 'exact';
      else state.activeTab = 'twotrain';

      $('loadingBanner').classList.add('hidden');
      $('summaryBar').classList.remove('hidden');
      $('resultsGrid').classList.remove('hidden');

      initMap();
      setTimeout(() => {
        if (state.map) state.map.invalidateSize();
        renderBaseMap(data);
      }, 60);
      renderActiveTab();
    } catch (err) {
      $('loadingBanner').classList.add('hidden');
      $('errorBanner').textContent = err.message || 'Unable to compute routes.';
      $('errorBanner').classList.remove('hidden');
    }
  }

  // -------------------------------------------------------------------------
  // Event Wiring
  // -------------------------------------------------------------------------
  document.addEventListener('DOMContentLoaded', () => {
    loadMeta();
    setupAutocomplete('fromInput', 'fromDropdown', 'fromBadge', 'from');
    setupAutocomplete('toInput', 'toDropdown', 'toBadge', 'to');

    $('radiusSlider').addEventListener('input', (e) => syncRadiusUI(e.target.value));
    $('gapSlider').addEventListener('input', (e) => syncGapUI(e.target.value));

    document.querySelectorAll('.preset-chips[data-target="radius"] button').forEach((btn) => {
      btn.addEventListener('click', () => syncRadiusUI(btn.dataset.val));
    });
    document.querySelectorAll('.preset-chips[data-target="gap"] button').forEach((btn) => {
      btn.addEventListener('click', () => syncGapUI(btn.dataset.val));
    });

    $('swapBtn').addEventListener('click', () => {
      const tmpCode = state.fromCode;
      state.fromCode = state.toCode;
      state.toCode = tmpCode;
      const tmpVal = $('fromInput').value;
      $('fromInput').value = $('toInput').value;
      $('toInput').value = tmpVal;
      $('fromBadge').textContent = state.fromCode;
      $('toBadge').textContent = state.toCode;
    });

    $('searchForm').addEventListener('submit', (e) => {
      e.preventDefault();
      runSearch();
    });

    document.querySelectorAll('.qr-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        state.fromCode = chip.dataset.from;
        state.toCode = chip.dataset.to;
        $('fromInput').value = chip.dataset.from;
        $('toInput').value = chip.dataset.to;
        $('fromBadge').textContent = chip.dataset.from;
        $('toBadge').textContent = chip.dataset.to;
        if (chip.dataset.r) syncRadiusUI(chip.dataset.r);
        if (chip.dataset.g) syncGapUI(chip.dataset.g);
        runSearch();
      });
    });

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.dataset.tab;
        renderActiveTab();
      });
    });

    $('filterBar').addEventListener('click', (e) => {
      const chip = e.target.closest('.filter-chip[data-st]');
      if (!chip) return;
      state.nearbyStationFilter = chip.dataset.st;
      renderActiveTab();
    });

    $('filterBar').addEventListener('change', (e) => {
      if (e.target.id === 'twoTrainSortSelect') {
        state.twoTrainSort = e.target.value;
        renderActiveTab();
      }
    });

    $('cardsList').addEventListener('click', (e) => {
      const ttBtn = e.target.closest('button[data-timetable]');
      if (ttBtn) {
        e.stopPropagation();
        openTimetable(ttBtn.dataset.timetable, ttBtn.dataset.hl);
        return;
      }
      const card = e.target.closest('.route-card');
      if (!card || !state.lastData) return;
      state.selectedCardId = card.dataset.cardId;
      document.querySelectorAll('.route-card').forEach((el) => el.classList.remove('selected'));
      card.classList.add('selected');

      if (card.dataset.kind === 'direct') {
        const pool = state.activeTab === 'exact' ? state.lastData.exactDirect : state.lastData.nearbyDirect;
        const found = pool.find((t) => t.trainNo === card.dataset.trainNo && t.fromCode === card.dataset.from);
        highlightDirectRoute(found);
      } else {
        const found = state.lastData.twoTrainPlans.find((p) => p.id === card.dataset.cardId);
        highlightTwoTrainPlan(found);
      }
    });

    $('fitMapBtn').addEventListener('click', () => renderBaseMap(state.lastData));
    $('closeModalBtn').addEventListener('click', () => $('timetableModal').classList.add('hidden'));
    $('timetableModal').addEventListener('click', (e) => {
      if (e.target === $('timetableModal')) $('timetableModal').classList.add('hidden');
    });

    // Festival / Waitlisted Alternative Mode toggle
    if ($('festivalModeBtn')) {
      $('festivalModeBtn').addEventListener('click', () => {
        state.festivalMode = !state.festivalMode;
        $('festivalModeBtn').classList.toggle('active', state.festivalMode);
        if (state.festivalMode) {
          syncRadiusUI(300);
          syncGapUI(360);
          $('destRadiusToggle').checked = true;
          if ($('destRadiusSelect')) $('destRadiusSelect').value = 'same';
        }
        runSearch();
      });
    }

    // Running Days filter chips
    if ($('daysFilterRow')) {
      $('daysFilterRow').addEventListener('click', (e) => {
        const chip = e.target.closest('.day-chip[data-day]');
        if (!chip) return;
        state.dayFilter = chip.dataset.day;
        document.querySelectorAll('.day-chip').forEach((el) => el.classList.remove('active'));
        chip.classList.add('active');
        renderActiveTab();
      });
    }

    // Register Service Worker for PWA installability
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }

    // Support URL params (from SEO landing pages & WhatsApp shared links)
    const params = new URLSearchParams(window.location.search);
    const pFrom = (params.get('from') || '').trim().toUpperCase();
    const pTo = (params.get('to') || '').trim().toUpperCase();
    const pRadius = parseInt(params.get('radius') || '', 10);
    const pGap = parseInt(params.get('gap') || '', 10);
    if (pFrom) {
      state.fromCode = pFrom;
      $('fromInput').value = pFrom;
      $('fromBadge').textContent = pFrom;
    }
    if (pTo) {
      state.toCode = pTo;
      $('toInput').value = pTo;
      $('toBadge').textContent = pTo;
    }

    // Live Tools: PNR, Live Running Status, Fare
    const openToolModal = (badge, title, subtitle, htmlContent) => {
      $('modalType').textContent = badge;
      $('modalTitle').textContent = title;
      $('modalMeta').textContent = subtitle || '';
      $('modalBody').innerHTML = htmlContent;
      $('timetableModal').classList.remove('hidden');
    };

    const renderKeyVals = (obj) => {
      if (!obj || typeof obj !== 'object') {
        return `<pre style="white-space:pre-wrap;font-size:0.8rem;background:#f8fafd;padding:12px;border-radius:10px;border:1px solid #e2e8f2;">${escapeHtml(JSON.stringify(obj, null, 2))}</pre>`;
      }
      return `<pre style="white-space:pre-wrap;font-size:0.8rem;background:#f8fafd;padding:12px;border-radius:10px;border:1px solid #e2e8f2;max-height:70vh;overflow:auto;">${escapeHtml(JSON.stringify(obj, null, 2))}</pre>`;
    };

    if ($('pnrToolForm')) {
      $('pnrToolForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const pnr = $('pnrToolInput').value.trim().replace(/\D/g, '');
        if (pnr.length !== 10) {
          openToolModal('PNR', 'Invalid PNR', '', '<div class="error-banner">Please enter a valid 10-digit PNR number.</div>');
          return;
        }
        openToolModal('PNR', `Checking PNR ${pnr}…`, 'Live Indian Railways lookup', '<div class="loading-banner" style="box-shadow:none;border:0"><div class="spinner"></div><span>Fetching live PNR status…</span></div>');
        try {
          const res = await fetch(`/api/pnr/${encodeURIComponent(pnr)}`);
          const d = await res.json();
          if (!res.ok) throw new Error(d.error || 'PNR lookup failed');
          openToolModal('PNR', `PNR ${pnr}`, `Source: ${d.source || 'live'}`, renderKeyVals(d.data));
        } catch (err) {
          openToolModal('PNR', `PNR ${pnr}`, '', `<div class="error-banner">${escapeHtml(err.message)}</div>`);
        }
      });
    }

    if ($('liveStatusToolForm')) {
      $('liveStatusToolForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const tno = $('liveStatusToolInput').value.trim();
        if (!tno) return;
        openToolModal('LIVE', `Train ${tno} Running Status`, 'Fetching live position…', '<div class="loading-banner" style="box-shadow:none;border:0"><div class="spinner"></div><span>Fetching live train status…</span></div>');
        try {
          const res = await fetch(`/api/live-status/${encodeURIComponent(tno)}`);
          const d = await res.json();
          if (!res.ok) throw new Error(d.error || 'Live status fetch failed');
          openToolModal('LIVE', `Train ${tno} Live Status`, `Source: ${d.source || 'live'}`, renderKeyVals(d.data));
        } catch (err) {
          openToolModal('LIVE', `Train ${tno}`, '', `<div class="error-banner">${escapeHtml(err.message)}</div>`);
        }
      });
    }

    if ($('fareToolBtn')) {
      $('fareToolBtn').addEventListener('click', async () => {
        const cls = $('fareClassSelect') ? $('fareClassSelect').value : '3A';
        const from = state.fromCode;
        const to = state.toCode;
        openToolModal('FARE', `${from} → ${to} (${cls})`, 'Fetching live fare…', '<div class="loading-banner" style="box-shadow:none;border:0"><div class="spinner"></div><span>Checking fare estimate…</span></div>');
        try {
          const res = await fetch(`/api/fare?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&class=${encodeURIComponent(cls)}&quota=GN`);
          const d = await res.json();
          if (!res.ok) throw new Error(d.error || 'Fare fetch failed');
          openToolModal('FARE', `Fare: ${from} → ${to} (${cls})`, `Source: ${d.source || 'live'}`, renderKeyVals(d.data));
        } catch (err) {
          openToolModal('FARE', `Fare: ${from} → ${to}`, '', `<div class="error-banner">${escapeHtml(err.message)}</div>`);
        }
      });
    }

    // Default Travel Date picker to tomorrow (YYYY-MM-DD)
    if ($('dateInput')) {
      const tmr = new Date(Date.now() + 86400000);
      const iso = `${tmr.getFullYear()}-${String(tmr.getMonth() + 1).padStart(2, '0')}-${String(tmr.getDate()).padStart(2, '0')}`;
      $('dateInput').value = iso;
      $('dateInput').addEventListener('change', () => runSearch());
    }

    // Run default (or URL-linked) search immediately!
    syncRadiusUI(Number.isFinite(pRadius) ? pRadius : 200);
    syncGapUI(Number.isFinite(pGap) ? pGap : 240);
    runSearch();
  });
})();
