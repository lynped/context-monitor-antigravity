(() => {
  const POLL_MS = 1800;
  const HIDDEN_POLL_MS = 15000;
  const RING_CIRCUMFERENCE = 2 * Math.PI * 38; // r=38 -> 238.761

  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const currentConvId = () => window.sidecar?.conversationId || params.get('conversationId') || '';

  const state = {
    data: null,
    settingsDirty: false,
    handoffBusy: false,
    autoTimer: null,
    autoCountdown: 0,
    autoCancelledForConv: new Set(),
    lastResult: null,
    pollHandle: null,
  };

  // Sync light/dark data-theme from host CSS variables injected by preload.js
  function syncTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f6f7f9)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const lum =
      c.startsWith('oklch(') || c.startsWith('oklab(')
        ? nums[0]
        : (() => {
            const scale = c.startsWith('color(') ? 1 : 255;
            const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
            return 0.2126 * r + 0.7152 * g + 0.0722 * b;
          })();
    document.documentElement.dataset.theme = lum < 0.48 ? 'dark' : 'light';
  }
  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  async function apiGet(path) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, { method: 'GET' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function apiPost(path, payload) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  }

  function fmtTokens(n) {
    const num = Number(n) || 0;
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 1_000) return `${Math.round(num / 1_000)}K`;
    return `${num}`;
  }

  let toastTimer = null;
  function showToast(msg, ms = 3200) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
  }

  function effectiveThresholds(settings, maxTokens) {
    const maxK = Math.max(20, Math.floor((maxTokens || 1_000_000) / 1000));
    const redCap = Math.max(20, Math.round(maxK * 0.8));
    const yellowCap = Math.max(10, Math.min(redCap - 10, Math.round(maxK * 0.6)));
    const redK = Math.min(settings.redK || 300, redCap);
    const yellowK = Math.min(settings.yellowK || 150, Math.min(yellowCap, redK - 10));
    const autoThresholdK = Math.min(settings.autoThresholdK || 300, redCap);
    return { yellowK, redK, autoThresholdK };
  }

  function classifyLevel(tokens, thresholds) {
    const y = (thresholds.yellowK || 150) * 1000;
    const r = (thresholds.redK || 300) * 1000;
    if (tokens >= r) {
      return {
        cls: 'lvl-red',
        label: 'Rất nặng',
        advice: 'Ngữ cảnh đã rất đầy, nên bấm Lưu Handoff & Mở chat mới ngay để giữ tốc độ và độ chính xác.',
      };
    }
    if (tokens >= y) {
      return {
        cls: 'lvl-yellow',
        label: 'Hơi nặng',
        advice: 'Ngữ cảnh đã dày dần, xong việc nhỏ này thì nên mở chat mới cho mượt.',
      };
    }
    return {
      cls: 'lvl-green',
      label: tokens > 0 ? 'Ổn định' : 'Sẵn sàng',
      advice:
        tokens > 0
          ? 'Ngữ cảnh còn rất thoáng, bạn cứ tiếp tục trao đổi thoải mái.'
          : 'Phiên chat mới tinh — số liệu Context Window sẽ cập nhật ngay sau lượt trả lời đầu tiên.',
    };
  }

  function setLevelClasses(el, lvlCls) {
    el.classList.remove('lvl-green', 'lvl-yellow', 'lvl-red');
    el.classList.add(lvlCls);
  }

  function renderChart(series, settings, maxTokens) {
    const svg = $('ctx-chart');
    $('chart-sub').textContent = `${series.length} lượt gọi model`;
    if (!series.length) {
      svg.innerHTML = `<text x="160" y="60" text-anchor="middle" fill="var(--cm-muted)" font-size="11">Chưa có dữ liệu bước nào</text>`;
      return;
    }

    const W = 320;
    const H = 112;
    const padL = 6;
    const padR = 6;
    const padT = 10;
    const padB = 14;
    const yellowVal = (settings.yellowK || 150) * 1000;
    const redVal = (settings.redK || 300) * 1000;
    const peak = Math.max(...series.map((p) => p.contextTokens), redVal * 1.15, 50_000);
    const yMax = Math.min(maxTokens, Math.max(peak, 50_000));

    const xOf = (i) =>
      series.length === 1
        ? padL + (W - padL - padR) / 2
        : padL + (i / (series.length - 1)) * (W - padL - padR);
    const yOf = (v) => padT + (1 - Math.min(1, v / yMax)) * (H - padT - padB);

    const pts = series.map((p, i) => [xOf(i), yOf(p.contextTokens)]);
    const linePath = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    const areaPath =
      `${linePath} L${pts[pts.length - 1][0].toFixed(1)},${(H - padB).toFixed(1)} ` +
      `L${pts[0][0].toFixed(1)},${(H - padB).toFixed(1)} Z`;

    const yYellow = yOf(yellowVal);
    const yRed = yOf(redVal);
    const lastPt = pts[pts.length - 1];
    const lastTokens = series[series.length - 1].contextTokens;
    const strokeCol = lastTokens >= redVal ? 'var(--cm-red)' : lastTokens >= yellowVal ? 'var(--cm-amber)' : 'var(--cm-green)';

    svg.innerHTML = `
      <defs>
        <linearGradient id="cm-area-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${strokeCol}" stop-opacity="0.28"/>
          <stop offset="100%" stop-color="${strokeCol}" stop-opacity="0.02"/>
        </linearGradient>
      </defs>
      ${yellowVal < yMax && yYellow >= padT && yYellow <= H - padB ? `<line x1="${padL}" y1="${yYellow.toFixed(1)}" x2="${W - padR}" y2="${yYellow.toFixed(1)}" stroke="#eab308" stroke-dasharray="3 3" stroke-width="1" opacity="0.7"/>` : ''}
      ${redVal < yMax && yRed >= padT && yRed <= H - padB ? `<line x1="${padL}" y1="${yRed.toFixed(1)}" x2="${W - padR}" y2="${yRed.toFixed(1)}" stroke="#ef4444" stroke-dasharray="3 3" stroke-width="1" opacity="0.75"/>` : ''}
      <path d="${areaPath}" fill="url(#cm-area-grad)"/>
      <path d="${linePath}" fill="none" stroke="${strokeCol}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
      <circle cx="${lastPt[0].toFixed(1)}" cy="${lastPt[1].toFixed(1)}" r="3.5" fill="${strokeCol}"/>
    `;
  }

  function renderQuotaAnalytics(analytics) {
    const heavy = analytics?.mostQuotaHeavy;
    const eff = analytics?.mostEfficient;

    if (!heavy) {
      $('quota-heavy-badge').textContent = '—';
      $('quota-heavy-name').textContent = 'Chưa có dữ liệu phiên';
      $('quota-heavy-meta').textContent = 'Sẽ tự phân tích sau lượt gọi model đầu tiên';
    } else {
      $('quota-heavy-badge').textContent = `${heavy.quotaPct}% quota`;
      $('quota-heavy-name').textContent = heavy.label;
      $('quota-heavy-name').title = heavy.topTask ? `Phần việc lớn nhất: ${heavy.topTask}` : heavy.label;
      const topNote = heavy.topTask && heavy.topTask !== heavy.label ? ` · Nổi bật: ${heavy.topTask}` : '';
      $('quota-heavy-meta').textContent = `${heavy.reason}${topNote}`;
    }

    if (!eff) {
      $('quota-eff-badge').textContent = '—';
      $('quota-eff-name').textContent = 'Chưa có dữ liệu phiên';
      $('quota-eff-meta').textContent = 'Đánh giá theo Cache hit, tỉ lệ không lỗi & hiệu suất đầu ra';
    } else {
      $('quota-eff-badge').textContent = `Điểm ${eff.efficiencyScore}/100`;
      $('quota-eff-name').textContent = eff.label;
      $('quota-eff-name').title = eff.label;
      $('quota-eff-meta').textContent = eff.reason;
    }

    const renderList = (containerId, rows, bestLabel, isTaskList = false) => {
      const box = $(containerId);
      if (!rows || !rows.length) {
        box.innerHTML = '<div class="field-hint">Chưa có dữ liệu phân bổ.</div>';
        return;
      }
      box.innerHTML = '';
      rows.forEach((row, idx) => {
        const el = document.createElement('div');
        el.className = 'bd-item';

        const top = document.createElement('div');
        top.className = 'bd-top';
        const name = document.createElement('span');
        name.className = 'bd-name';
        name.textContent = row.label;
        name.title = row.label;
        const pct = document.createElement('span');
        pct.className = 'bd-pct';
        pct.textContent = `${row.quotaPct}%`;
        top.append(name, pct);

        const track = document.createElement('div');
        track.className = 'bd-bar-track';
        const fill = document.createElement('div');
        const isEff = !isTaskList && bestLabel && row.label === bestLabel && idx !== 0;
        fill.className = `bd-bar-fill${idx === 0 ? ' is-top' : isEff ? ' is-eff' : ''}`;
        fill.style.width = `${Math.max(4, Math.min(100, row.quotaPct))}%`;
        track.appendChild(fill);

        const meta = document.createElement('div');
        meta.className = 'bd-meta';
        const pieces = [
          `+${fmtTokens(row.inputTokens)} in`,
          `${fmtTokens(row.outputTokens)} out`,
          `${row.cacheHitPct}% cache`,
          `${row.calls} lượt`,
          row.errors > 0 ? `${row.errors} lỗi` : '0 lỗi',
        ];
        if (isTaskList && row.categoryLabel) pieces.unshift(row.categoryLabel);
        meta.textContent = pieces.join(' · ');

        el.append(top, track, meta);
        box.appendChild(el);
      });
    };

    renderList('quota-cat-list', analytics?.categories || [], eff?.label, false);
    renderList('quota-task-list', analytics?.tasks || [], '', true);
  }

  function renderHandoffHistory(list) {
    const box = $('handoff-list');
    if (!list || !list.length) {
      box.innerHTML = `<div class="field-hint">Chưa có file Handoff nào được lưu.</div>`;
      return;
    }
    box.innerHTML = '';
    for (const item of list.slice(0, 6)) {
      const row = document.createElement('div');
      row.className = 'handoff-item';

      const info = document.createElement('div');
      info.className = 'handoff-item-info';
      const title = document.createElement('div');
      title.className = 'handoff-item-title';
      title.textContent = item.title || item.fileName;
      title.title = item.handoffPath || '';
      const meta = document.createElement('div');
      meta.className = 'handoff-item-meta';
      meta.textContent = `${item.createdAtVn || ''} · ${fmtTokens(item.contextTokens)} (${item.pct}%) · ${item.modelName || ''}`;
      info.append(title, meta);

      const btns = document.createElement('div');
      btns.className = 'handoff-item-btns';

      const openFileBtn = document.createElement('button');
      openFileBtn.type = 'button';
      openFileBtn.className = 'mini-btn';
      openFileBtn.textContent = 'Xem';
      openFileBtn.addEventListener('click', () => openFileInPane(item.handoffUri, item.handoffPath));
      btns.appendChild(openFileBtn);

      if (item.newConversationId) {
        const openConvBtn = document.createElement('button');
        openConvBtn.type = 'button';
        openConvBtn.className = 'mini-btn mini-primary';
        openConvBtn.textContent = 'Chat mới';
        openConvBtn.addEventListener('click', () => openConversation(item.newConversationId));
        btns.appendChild(openConvBtn);
      }

      row.append(info, btns);
      box.appendChild(row);
    }
  }

  function syncSettingsForm(settings, availableModels) {
    if (state.settingsDirty) return;
    $('set-auto-enabled').checked = Boolean(settings.autoEnabled);
    $('set-auto-mode').value = settings.autoMode || 'handoff_and_open';
    $('set-yellow-k').value = settings.yellowK ?? 150;
    $('set-red-k').value = settings.redK ?? 300;
    $('set-auto-k').value = settings.autoThresholdK ?? 300;
    $('set-custom-prompt').value = settings.customPrompt || '';

    const sel = $('set-model-override');
    const prevVal = settings.modelOverride || '';
    const existingIds = [...sel.options].map((o) => o.value);
    const desiredIds = ['', ...(availableModels || []).map((m) => m.id)];
    if (existingIds.join('|') !== desiredIds.join('|')) {
      sel.innerHTML = '<option value="">Giữ nguyên đúng model phiên cũ (Khuyên dùng)</option>';
      for (const m of availableModels || []) {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = `${m.name} (${m.id})`;
        sel.appendChild(opt);
      }
    }
    sel.value = prevVal;
  }

  function render(data) {
    state.data = data;
    const { metrics, model, settings } = data;
    const used = metrics.contextTokens || 0;
    const max = model.maxTokens || 1_000_000;
    const eff = effectiveThresholds(settings, max);
    const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
    const lvl = classifyLevel(used, eff);

    // Top bar
    const topDot = $('top-dot');
    setLevelClasses(topDot, lvl.cls);
    topDot.classList.toggle('running', data.runState === 'RUN_STATE_RUNNING');
    $('conv-title').textContent = data.title || 'Phiên hội thoại hiện tại';
    $('conv-title-wrap').title = data.title || '';

    // Gauge
    const arc = $('gauge-arc');
    setLevelClasses(arc, lvl.cls);
    const offset = RING_CIRCUMFERENCE * (1 - pct / 100);
    arc.setAttribute('stroke-dasharray', RING_CIRCUMFERENCE.toFixed(2));
    arc.setAttribute('stroke-dashoffset', offset.toFixed(2));
    $('gauge-pct').textContent = `${pct}%`;
    $('gauge-mode').textContent = settings.autoEnabled ? 'Tự động' : 'Thủ công';

    // Right column
    setLevelClasses($('level-orb'), lvl.cls);
    const lvlEl = $('level-text');
    setLevelClasses(lvlEl, lvl.cls);
    lvlEl.textContent = lvl.label;
    $('tokens-used').textContent = fmtTokens(used);
    $('tokens-max').textContent = `/ ${fmtTokens(max)}`;

    const badge = $('model-badge');
    badge.textContent = model.displayName || 'Chưa xác định';
    badge.title = model.launchId ? `Model ID: ${model.launchId}` : '';

    // Advice & Legend
    $('advice-text').textContent = metrics.hasAiHandoff
      ? `${lvl.advice} (Đã có sẵn bản tóm tắt sâu HANDOFF_AI.md)`
      : lvl.advice;
    $('legend-green').textContent = `<${eff.yellowK}K`;
    $('legend-yellow').textContent = `${eff.yellowK}K–${eff.redK}K`;
    $('legend-red').textContent = `≥${eff.redK}K`;

    // Technical details & chart
    renderQuotaAnalytics(metrics.analytics);
    renderChart(metrics.series || [], eff, max);
    $('stat-input').textContent = fmtTokens(metrics.inputTokens);
    $('stat-cache').textContent = `${fmtTokens(metrics.cacheReadTokens)} (${metrics.cacheHitPct || 0}%)`;
    $('stat-output').textContent = fmtTokens(metrics.totalOutputTokens);
    $('stat-turns').textContent = `${metrics.userTurns || 0} / ${metrics.toolCalls || 0}`;
    $('meta-model-id').textContent = model.launchId || model.rawId || '—';
    $('meta-run-state').textContent =
      data.runState === 'RUN_STATE_RUNNING'
        ? 'Đang xử lý…'
        : data.runState === 'RUN_STATE_CANCELLING'
          ? 'Đang dừng…'
          : 'Rảnh (IDLE)';
    $('meta-project-id').textContent = data.projectId || 'outside-of-project';

    renderHandoffHistory(data.recentHandoffs || []);
    syncSettingsForm(settings, data.availableModels || []);

    evaluateAutoHandoff(data, eff);
  }

  // -------------------------------------------------------------------------
  // Safe Auto-Handoff scheduler (only triggers when IDLE + 5s cancelable timer)
  // -------------------------------------------------------------------------

  function stopAutoCountdown() {
    if (state.autoTimer) {
      clearInterval(state.autoTimer);
      state.autoTimer = null;
    }
    state.autoCountdown = 0;
  }

  function evaluateAutoHandoff(data, eff) {
    const banner = $('auto-banner');
    const convId = data.conversationId;
    const { settings, metrics, runState, autoAlreadyHandled } = data;
    const autoK = eff?.autoThresholdK || settings.autoThresholdK || 300;
    const threshold = autoK * 1000;
    const exceeded = Boolean(convId) && (metrics.contextTokens || 0) >= threshold;

    if (
      !settings.autoEnabled ||
      settings.autoMode === 'warn_only' ||
      !exceeded ||
      autoAlreadyHandled ||
      state.autoCancelledForConv.has(convId) ||
      state.handoffBusy
    ) {
      if (state.autoTimer) stopAutoCountdown();
      banner.classList.add('hidden');
      return;
    }

    if (runState === 'RUN_STATE_RUNNING') {
      stopAutoCountdown();
      $('auto-banner-text').textContent = `Đã chạm ngưỡng tự động (${autoK}K) — chờ lượt chạy xong để tự lưu Handoff…`;
      $('btn-auto-now').classList.add('hidden');
      banner.classList.remove('hidden');
      return;
    }

    // IDLE and above threshold -> start 5-second countdown once
    $('btn-auto-now').classList.remove('hidden');
    if (!state.autoTimer) {
      state.autoCountdown = 5;
      const actionLabel =
        settings.autoMode === 'handoff_only'
          ? 'Tự động lưu file Handoff'
          : 'Tự động lưu Handoff & mở chat mới';
      const updateBanner = () => {
        $('auto-banner-text').textContent = `${actionLabel} sau ${state.autoCountdown}s…`;
        banner.classList.remove('hidden');
      };
      updateBanner();
      state.autoTimer = setInterval(() => {
        state.autoCountdown -= 1;
        if (state.autoCountdown <= 0) {
          stopAutoCountdown();
          banner.classList.add('hidden');
          triggerHandoff({
            openNewChat: settings.autoMode !== 'handoff_only',
            isAuto: true,
          });
        } else {
          updateBanner();
        }
      }, 1000);
    }
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  function openConversation(convId) {
    if (!convId) return;
    if (window.sidecar?.ui?.toggleConversation) {
      window.sidecar.ui.toggleConversation(convId);
    } else {
      showToast(`Đã tạo phiên mới: ${convId}`);
    }
  }

  function openFileInPane(uri, fallbackPath) {
    if (uri && window.sidecar?.ui?.toggleAuxPane) {
      window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri });
    } else if (fallbackPath) {
      navigator.clipboard?.writeText(fallbackPath).catch(() => {});
      showToast(`Đã sao chép đường dẫn: ${fallbackPath}`);
    }
  }

  function showResultBanner({ isError, title, sub, newConversationId, handoffUri, handoffPath }) {
    state.lastResult = { newConversationId, handoffUri, handoffPath };
    const box = $('result-banner');
    box.classList.toggle('is-error', Boolean(isError));
    $('result-title').textContent = title;
    $('result-sub').textContent = sub || '';
    $('btn-open-new-conv').classList.toggle('hidden', !newConversationId);
    $('btn-open-handoff-file').classList.toggle('hidden', !handoffUri);
    box.classList.remove('hidden');
  }

  async function triggerHandoff({ openNewChat = true, isAuto = false } = {}) {
    if (state.handoffBusy) return;
    const convId = currentConvId();
    if (!convId) {
      showToast('Không tìm thấy phiên hội thoại hiện tại.');
      return;
    }

    stopAutoCountdown();
    $('auto-banner').classList.add('hidden');
    state.handoffBusy = true;

    const btn = $('btn-handoff');
    const saveOnlyBtn = $('btn-save-only');
    const aiSumBtn = $('btn-ai-summarize');
    const lbl = $('btn-handoff-label');
    btn.disabled = true;
    saveOnlyBtn.disabled = true;
    aiSumBtn.disabled = true;
    lbl.textContent = openNewChat
      ? 'Đang lưu Handoff & mở chat mới…'
      : 'Đang lưu file Handoff…';

    try {
      const res = await apiPost('/api/handoff', {
        conversationId: convId,
        openNewChat,
        isAuto,
      });

      if (res.newConversationId) {
        showResultBanner({
          isError: false,
          title: `Đã lưu Handoff & mở phiên mới (${res.modelDisplayName})`,
          sub: `File: ${res.fileName}`,
          newConversationId: res.newConversationId,
          handoffUri: res.handoffUri,
          handoffPath: res.handoffPath,
        });
        showToast(`Đã chuyển sang phiên mới giữ nguyên ${res.modelDisplayName}!`);
        openConversation(res.newConversationId);
      } else if (res.ok) {
        showResultBanner({
          isError: false,
          title: 'Đã lưu file Handoff thành công',
          sub: res.handoffPath,
          handoffUri: res.handoffUri,
          handoffPath: res.handoffPath,
        });
        openFileInPane(res.handoffUri, res.handoffPath);
      } else {
        showResultBanner({
          isError: true,
          title: 'Đã lưu file Handoff, nhưng mở chat mới gặp lỗi',
          sub: `${res.error || 'Lỗi không xác định'} · File đã lưu: ${res.fileName}`,
          handoffUri: res.handoffUri,
          handoffPath: res.handoffPath,
        });
      }
      await poll(true);
    } catch (err) {
      showResultBanner({
        isError: true,
        title: 'Không thể hoàn tất Handoff',
        sub: err.message,
      });
    } finally {
      state.handoffBusy = false;
      btn.disabled = false;
      saveOnlyBtn.disabled = false;
      aiSumBtn.disabled = false;
      lbl.textContent = '1-Click: Lưu Handoff & Mở chat mới';
    }
  }

  async function requestAiDeepSummary() {
    const convId = currentConvId();
    if (!convId || !window.sidecar?.agent?.sendMessage) {
      showToast('Chức năng này chỉ hoạt động bên trong Antigravity.');
      return;
    }
    const prompt =
      'Hãy viết nhanh một bản tóm tắt Handoff chi tiết tiến trình đang làm (mục tiêu, phần đã xong kèm đường dẫn tệp, quyết định kỹ thuật, phần đang dang dở và bước tiếp theo) lưu vào file `HANDOFF_AI.md` trong thư mục artifact của phiên hiện tại để Context Monitor nhúng vào khi chuyển sang phiên mới.';
    try {
      await window.sidecar.agent.sendMessage(prompt, convId);
      showToast('Đã gửi yêu cầu tóm tắt sâu tới Agent hiện tại.');
    } catch (err) {
      showToast(`Không gửi được yêu cầu: ${err.message}`);
    }
  }

  async function saveSettingsFromForm() {
    const payload = {
      autoEnabled: $('set-auto-enabled').checked,
      autoMode: $('set-auto-mode').value,
      yellowK: Number($('set-yellow-k').value),
      redK: Number($('set-red-k').value),
      autoThresholdK: Number($('set-auto-k').value),
      modelOverride: $('set-model-override').value,
      customPrompt: $('set-custom-prompt').value,
    };
    try {
      await apiPost('/api/settings', payload);
      state.settingsDirty = false;
      showToast('Đã lưu cài đặt Context Monitor.');
      await poll(true);
    } catch (err) {
      showToast(`Lỗi lưu cài đặt: ${err.message}`);
    }
  }

  async function resetSettings() {
    try {
      await apiPost('/api/settings', { reset: true });
      state.settingsDirty = false;
      showToast('Đã khôi phục cài đặt mặc định.');
      await poll(true);
    } catch (err) {
      showToast(`Lỗi khôi phục cài đặt: ${err.message}`);
    }
  }

  // -------------------------------------------------------------------------
  // Polling & UI bindings
  // -------------------------------------------------------------------------

  async function poll(force = false) {
    const convId = currentConvId();
    const qs = new URLSearchParams();
    if (convId) qs.set('conversationId', convId);
    if (force) qs.set('refresh', '1');
    try {
      const data = await apiGet(`/api/context?${qs.toString()}`);
      render(data);
    } catch (err) {
      $('advice-text').textContent = `Mất kết nối tạm thời với Context Monitor (${err.message}). Đang thử lại…`;
    }
  }

  function schedulePoll() {
    clearTimeout(state.pollHandle);
    const delay = document.hidden ? HIDDEN_POLL_MS : POLL_MS;
    state.pollHandle = setTimeout(async () => {
      await poll(false);
      schedulePoll();
    }, delay);
  }

  function setupAccordion(btnId, bodyId, labelId, collapsedText, expandedText) {
    const btn = $(btnId);
    const body = $(bodyId);
    const label = $(labelId);
    btn.addEventListener('click', () => {
      const open = body.classList.toggle('hidden') === false;
      btn.setAttribute('aria-expanded', String(open));
      label.textContent = open ? expandedText : collapsedText;
    });
  }

  setupAccordion('acc-quota-btn', 'acc-quota-body', 'acc-quota-label', 'Chi tiết ▾', 'Thu gọn ▴');
  setupAccordion('acc-details-btn', 'acc-details-body', 'acc-details-label', 'Xem thêm ▾', 'Thu gọn ▴');
  setupAccordion('acc-settings-btn', 'acc-settings-body', 'acc-settings-label', 'Tùy chỉnh ▾', 'Thu gọn ▴');

  $('btn-refresh').addEventListener('click', async () => {
    const b = $('btn-refresh');
    b.classList.add('spinning');
    await poll(true);
    setTimeout(() => b.classList.remove('spinning'), 350);
  });

  $('btn-handoff').addEventListener('click', () => triggerHandoff({ openNewChat: true, isAuto: false }));
  $('btn-save-only').addEventListener('click', () => triggerHandoff({ openNewChat: false, isAuto: false }));
  $('btn-ai-summarize').addEventListener('click', requestAiDeepSummary);

  $('btn-auto-now').addEventListener('click', () => {
    const mode = state.data?.settings?.autoMode || 'handoff_and_open';
    triggerHandoff({ openNewChat: mode !== 'handoff_only', isAuto: true });
  });
  $('btn-auto-cancel').addEventListener('click', () => {
    stopAutoCountdown();
    const convId = currentConvId();
    if (convId) state.autoCancelledForConv.add(convId);
    $('auto-banner').classList.add('hidden');
    showToast('Đã tạm hủy tự động Handoff cho phiên này.');
  });

  $('btn-open-new-conv').addEventListener('click', () => openConversation(state.lastResult?.newConversationId));
  $('btn-open-handoff-file').addEventListener('click', () =>
    openFileInPane(state.lastResult?.handoffUri, state.lastResult?.handoffPath),
  );
  $('btn-dismiss-result').addEventListener('click', () => $('result-banner').classList.add('hidden'));

  for (const id of [
    'set-auto-enabled',
    'set-auto-mode',
    'set-yellow-k',
    'set-red-k',
    'set-auto-k',
    'set-model-override',
    'set-custom-prompt',
  ]) {
    $(id).addEventListener('input', () => { state.settingsDirty = true; });
    $(id).addEventListener('change', () => { state.settingsDirty = true; });
  }
  $('btn-save-settings').addEventListener('click', saveSettingsFromForm);
  $('btn-reset-settings').addEventListener('click', resetSettings);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) poll(false);
    schedulePoll();
  });

  poll(true).then(schedulePoll);
})();
