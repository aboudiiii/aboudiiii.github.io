"use strict";

(function () {
  const STORAGE_KEY = "jbn_zaytoon_loyalty_v2";
  const SVG_NS = "http://www.w3.org/2000/svg";
  const MAX_STAMPS = 6;

  // Geofence geometry constants (aligned with SVG viewBox 0 0 360 230)
  const SHOP_X = 180;
  const SHOP_Y = 64;
  const LANE_Y = 158;
  const CAR_MIN_X = 24;
  const CAR_MAX_X = 336;
  const PX_PER_METER = 0.52; // 100m = 52px, 200m = 104px, 350m = 182px

  const PRESET_MESSAGES = {
    breakfast: "صباح الخير! ريوك جبن وزيتون جاهز وحار — تفضل يمنا هسه.",
    discount: "جريب من جبن وزيتون؟ الك خصم 15% على طلبك إذا مريت علينا اليوم!",
    tea: "تفضل يم جبن وزيتون — استكان الجاي علينا ويا أي طلب اليوم!"
  };

  function createDefaultState() {
    return {
      activeTab: "pass",
      activeCustomerId: "c1",
      customers: [
        { id: "c1", code: "JZ-1042", name: "أحمد العاني", phone: "0770 ••• ••••", stamps: 4 },
        { id: "c2", code: "JZ-1048", name: "زهراء الكبيسي", phone: "0781 ••• ••••", stamps: 5 },
        { id: "c3", code: "JZ-1053", name: "مصطفى الدليمي", phone: "0780 ••• ••••", stamps: 2 },
        { id: "c4", code: "JZ-1061", name: "نور الهدى السامرائي", phone: "0771 ••• ••••", stamps: 6 }
      ],
      stats: {
        activeCards: 148,
        returningThisWeek: 37,
        rewardsRedeemed: 24
      },
      geo: {
        radiusMeters: 200,
        customerPos: 6,
        soundEnabled: true,
        customMessage: ""
      }
    };
  }

  function loadState() {
    const fallback = createDefaultState();
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.customers) || parsed.customers.length === 0) {
        return fallback;
      }

      const safeCustomers = parsed.customers
        .filter((c) => c && typeof c.id === "string" && typeof c.name === "string")
        .map((c, idx) => ({
          id: c.id,
          code: typeof c.code === "string" && c.code.trim() ? c.code.trim() : "JZ-" + String(1040 + idx),
          name: c.name.trim() || "زبون جبن وزيتون",
          phone: typeof c.phone === "string" ? c.phone : "",
          stamps: clampInt(c.stamps, 0, MAX_STAMPS, 0)
        }));

      if (safeCustomers.length === 0) return fallback;

      const hasActive = safeCustomers.some((c) => c.id === parsed.activeCustomerId);
      const validTab = ["pass", "geo", "cashier"].includes(parsed.activeTab) ? parsed.activeTab : "pass";

      return {
        activeTab: validTab,
        activeCustomerId: hasActive ? parsed.activeCustomerId : safeCustomers[0].id,
        customers: safeCustomers,
        stats: {
          activeCards: clampInt(parsed.stats && parsed.stats.activeCards, 0, 999999, fallback.stats.activeCards),
          returningThisWeek: clampInt(
            parsed.stats && parsed.stats.returningThisWeek,
            0,
            999999,
            fallback.stats.returningThisWeek
          ),
          rewardsRedeemed: clampInt(
            parsed.stats && parsed.stats.rewardsRedeemed,
            0,
            999999,
            fallback.stats.rewardsRedeemed
          )
        },
        geo: {
          radiusMeters: clampInt(parsed.geo && parsed.geo.radiusMeters, 100, 350, 200),
          customerPos: clampInt(parsed.geo && parsed.geo.customerPos, 0, 100, 6),
          soundEnabled: parsed.geo && typeof parsed.geo.soundEnabled === "boolean" ? parsed.geo.soundEnabled : true,
          customMessage: parsed.geo && typeof parsed.geo.customMessage === "string" ? parsed.geo.customMessage : ""
        }
      };
    } catch (_err) {
      return fallback;
    }
  }

  function saveState() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (_err) {
      // Ignore storage quota or private-mode failures
    }
  }

  function clampInt(val, min, max, fallback) {
    const n = Number.parseInt(val, 10);
    if (Number.isNaN(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function prefersReducedMotion() {
    return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function getActiveCustomer() {
    return state.customers.find((c) => c.id === state.activeCustomerId) || state.customers[0];
  }

  function getDynamicMessage(stamps) {
    if (stamps >= 6) {
      return "هديتك جاهزة! السادسة مجاناً بانتظارك هسه في جبن وزيتون.";
    }
    if (stamps === 5) {
      return "مبروك! كملت 5 زيارات — زيارتك الجاية بجبن وزيتون مجاناً!";
    }
    if (stamps === 4) {
      return "جريب من جبن وزيتون؟ باقي لك طلب واحد وتأخذ السادسة مجاناً!";
    }
    const left = 5 - stamps;
    const word = left === 2 ? "طلبين" : "طلبات";
    return "جريب من جبن وزيتون؟ تفضل يمنا، باقي لك " + String(left) + " " + word + " وتأخذ السادسة مجاناً!";
  }

  function getNotificationText() {
    const trimmed = state.geo.customMessage.trim();
    if (trimmed) return trimmed;
    return getDynamicMessage(getActiveCustomer().stamps);
  }

  // DOM Cache
  const dom = {
    headerStampPill: document.getElementById("header-stamp-pill"),
    pushBanner: document.getElementById("push-banner"),
    pushBannerText: document.getElementById("push-banner-text"),

    // Tabs
    tabButtons: Array.from(document.querySelectorAll(".tab-btn")),
    panels: {
      pass: document.getElementById("panel-pass"),
      geo: document.getElementById("panel-geo"),
      cashier: document.getElementById("panel-cashier")
    },

    // Tab 1: Pass
    confettiLayer: document.getElementById("confetti-layer"),
    passProgressPill: document.getElementById("pass-progress-pill"),
    passSubtitle: document.getElementById("pass-subtitle"),
    stampsGrid: document.getElementById("stamps-grid"),
    rewardBanner: document.getElementById("reward-banner"),
    passCustomerName: document.getElementById("pass-customer-name"),
    passCustomerPhone: document.getElementById("pass-customer-phone"),
    qrContainer: document.getElementById("qr-container"),
    qrCodeLabel: document.getElementById("qr-code-label"),
    btnPassStamp: document.getElementById("btn-pass-stamp"),
    btnWalletModal: document.getElementById("btn-wallet-modal"),
    editNameInput: document.getElementById("edit-name-input"),
    editPhoneInput: document.getElementById("edit-phone-input"),

    // Tab 2: Geofence
    geoZoneCircle: document.getElementById("geo-zone-circle"),
    geoZonePulse: document.getElementById("geo-zone-pulse"),
    geoDistanceLine: document.getElementById("geo-distance-line"),
    geoCustomerGroup: document.getElementById("geo-customer-group"),
    mapRadiusBadge: document.getElementById("map-radius-badge"),
    geoDistanceText: document.getElementById("geo-distance-text"),
    geoStatusPill: document.getElementById("geo-status-pill"),
    geoLaneHint: document.getElementById("geo-lane-hint"),
    btnSoundToggle: document.getElementById("btn-sound-toggle"),
    soundIcon: document.getElementById("sound-icon"),
    geoRadiusSlider: document.getElementById("geo-radius-slider"),
    geoRadiusValue: document.getElementById("geo-radius-value"),
    geoPosSlider: document.getElementById("geo-pos-slider"),
    geoPosValue: document.getElementById("geo-pos-value"),
    btnSimulateDrive: document.getElementById("btn-simulate-drive"),
    geoMsgInput: document.getElementById("geo-msg-input"),
    btnResetMsg: document.getElementById("btn-reset-msg"),
    presetChips: Array.from(document.querySelectorAll(".chip-btn")),

    // Tab 3: Cashier
    cashierActiveName: document.getElementById("cashier-active-name"),
    cashierActivePhone: document.getElementById("cashier-active-phone"),
    cashierActiveCount: document.getElementById("cashier-active-count"),
    cashierActiveStatus: document.getElementById("cashier-active-status"),
    cashierMiniDots: document.getElementById("cashier-mini-dots"),
    btnCashierStamp: document.getElementById("btn-cashier-stamp"),
    btnCashierRedeem: document.getElementById("btn-cashier-redeem"),
    kpiActiveCards: document.getElementById("kpi-active-cards"),
    kpiReturningWeek: document.getElementById("kpi-returning-week"),
    kpiRewardsRedeemed: document.getElementById("kpi-rewards-redeemed"),
    cashierCustomerList: document.getElementById("cashier-customer-list"),

    // Modal & Toast
    walletModal: document.getElementById("wallet-modal"),
    btnCloseModal: document.getElementById("btn-close-modal"),
    walletSaveBtns: Array.from(document.querySelectorAll("[data-wallet]")),
    toast: document.getElementById("toast")
  };

  let state = loadState();
  let wasInsideZone = computeGeo(state.geo.customerPos, state.geo.radiusMeters).isInside;
  let lastPoppedIndex = -1;
  let driveRafId = null;
  let bannerTimer = null;
  let toastTimer = null;
  let audioCtx = null;

  function svgEl(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      Object.keys(attrs).forEach((key) => {
        node.setAttribute(key, String(attrs[key]));
      });
    }
    return node;
  }

  function createCheckSvg() {
    const s = svgEl("svg", {
      viewBox: "0 0 24 24",
      width: "24",
      height: "24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "3",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true"
    });
    s.appendChild(svgEl("path", { d: "M5 13l4.2 4.2L19 7.5" }));
    return s;
  }

  function createGiftSvg() {
    const s = svgEl("svg", {
      viewBox: "0 0 24 24",
      width: "24",
      height: "24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true"
    });
    s.appendChild(svgEl("path", { d: "M20 12v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8" }));
    s.appendChild(svgEl("rect", { x: "2", y: "7", width: "20", height: "5", rx: "1" }));
    s.appendChild(svgEl("path", { d: "M12 22V7" }));
    s.appendChild(svgEl("path", { d: "M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7Z" }));
    s.appendChild(svgEl("path", { d: "M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7Z" }));
    return s;
  }

  // Deterministic procedural 21x21 QR-style SVG (zero external libs, zero innerHTML)
  function hashSeed(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function renderQrCode(seedText) {
    const size = 21;
    const grid = Array.from({ length: size }, () => Array(size).fill(false));
    const reserved = Array.from({ length: size }, () => Array(size).fill(false));

    function drawFinder(r0, c0) {
      for (let r = -1; r <= 7; r += 1) {
        for (let c = -1; c <= 7; c += 1) {
          const rr = r0 + r;
          const cc = c0 + c;
          if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
          reserved[rr][cc] = true;
          const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
          if (!inOuter) {
            grid[rr][cc] = false;
            continue;
          }
          const isBorder = r === 0 || r === 6 || c === 0 || c === 6;
          const isCore = r >= 2 && r <= 4 && c >= 2 && c <= 4;
          grid[rr][cc] = isBorder || isCore;
        }
      }
    }

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i += 1) {
      reserved[6][i] = true;
      reserved[i][6] = true;
      grid[6][i] = i % 2 === 0;
      grid[i][6] = i % 2 === 0;
    }

    // Dark module
    reserved[size - 8][8] = true;
    grid[size - 8][8] = true;

    // Seeded pseudo-random data modules
    let rng = hashSeed(seedText);
    function nextBit() {
      rng ^= rng << 13;
      rng ^= rng >>> 17;
      rng ^= rng << 5;
      return (rng >>> 0) % 2 === 1;
    }

    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (!reserved[r][c]) {
          grid[r][c] = nextBit();
        }
      }
    }

    const svg = svgEl("svg", {
      viewBox: "0 0 " + String(size + 2) + " " + String(size + 2),
      width: "92",
      height: "92",
      shapeRendering: "crispEdges",
      role: "img",
      "aria-label": "رمز الاستجابة السريعة لبطاقة الولاء"
    });
    svg.appendChild(svgEl("rect", { x: "0", y: "0", width: String(size + 2), height: String(size + 2), fill: "#ffffff" }));

    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (grid[r][c]) {
          svg.appendChild(
            svgEl("rect", {
              x: String(c + 1),
              y: String(r + 1),
              width: "1",
              height: "1",
              fill: "#234816"
            })
          );
        }
      }
    }

    dom.qrContainer.replaceChildren(svg);
  }

  function showToast(message) {
    dom.toast.textContent = message;
    dom.toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      dom.toast.hidden = true;
    }, 2600);
  }

  function playChime() {
    if (!state.geo.soundEnabled) return;
    try {
      const AudioContextRef = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextRef) return;
      if (!audioCtx) audioCtx = new AudioContextRef();
      if (audioCtx.state === "suspended") {
        audioCtx.resume().catch(() => {});
      }
      const now = audioCtx.currentTime;
      const notes = [587.33, 880.0]; // Soft D5 -> A5 chime
      notes.forEach((freq, i) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + i * 0.11);
        gain.gain.setValueAtTime(0.001, now + i * 0.11);
        gain.gain.exponentialRampToValueAtTime(0.11, now + i * 0.11 + 0.025);
        gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.11 + 0.36);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + i * 0.11);
        osc.stop(now + i * 0.11 + 0.4);
      });
    } catch (_err) {
      // Audio playback may be blocked until user interacts
    }
  }

  function showPushBanner(text) {
    dom.pushBannerText.textContent = text;
    dom.pushBanner.classList.remove("is-leaving");
    dom.pushBanner.hidden = false;
    // Restart animation cleanly
    void dom.pushBanner.offsetWidth;
    window.clearTimeout(bannerTimer);
    bannerTimer = window.setTimeout(hidePushBanner, 5500);
  }

  function hidePushBanner() {
    if (dom.pushBanner.hidden) return;
    dom.pushBanner.classList.add("is-leaving");
    window.clearTimeout(bannerTimer);
    bannerTimer = window.setTimeout(() => {
      dom.pushBanner.hidden = true;
      dom.pushBanner.classList.remove("is-leaving");
    }, 240);
  }

  function spawnConfetti() {
    if (prefersReducedMotion()) return;
    dom.confettiLayer.replaceChildren();
    const colors = ["#edb555", "#a9c94a", "#2f5e1e", "#fbf7ee", "#b97b12"];
    for (let i = 0; i < 20; i += 1) {
      const piece = document.createElement("span");
      piece.className = "confetti-piece";
      piece.style.left = String(6 + Math.random() * 88) + "%";
      piece.style.backgroundColor = colors[i % colors.length];
      piece.style.animationDelay = String((Math.random() * 0.28).toFixed(2)) + "s";
      piece.style.transform = "rotate(" + String(Math.round(Math.random() * 180)) + "deg)";
      dom.confettiLayer.appendChild(piece);
    }
    window.setTimeout(() => {
      dom.confettiLayer.replaceChildren();
    }, 1800);
  }

  function getProgressSubtitle(stamps) {
    if (stamps >= MAX_STAMPS) {
      return "كملت البطاقة! السادسة مجاناً جاهزة للصرف هسه.";
    }
    if (stamps === 5) {
      return "مبروك! بقى لك بس تختم الهدية السادسة وتصرفها.";
    }
    if (stamps === 4) {
      return "باقي لك طلب واحد وتوصل للهدية السادسة!";
    }
    const remaining = 5 - stamps;
    const noun = remaining === 2 ? "طلبين" : "طلبات";
    return "باقي لك " + String(remaining) + " " + noun + " وتفتح الهدية السادسة مجاناً.";
  }

  function computeGeo(posPercent, radiusMeters) {
    const carX = CAR_MIN_X + (posPercent / 100) * (CAR_MAX_X - CAR_MIN_X);
    const radiusPx = radiusMeters * PX_PER_METER;
    const distPx = Math.hypot(carX - SHOP_X, LANE_Y - SHOP_Y);
    const distMeters = Math.round(distPx / PX_PER_METER);
    return {
      carX,
      radiusPx,
      distMeters,
      isInside: distPx <= radiusPx
    };
  }

  // Rendering Functions
  function renderTabs() {
    dom.tabButtons.forEach((btn) => {
      const isCurrent = btn.dataset.tab === state.activeTab;
      btn.classList.toggle("is-active", isCurrent);
      btn.setAttribute("aria-selected", isCurrent ? "true" : "false");
    });

    Object.keys(dom.panels).forEach((key) => {
      const isCurrent = key === state.activeTab;
      dom.panels[key].hidden = !isCurrent;
      dom.panels[key].classList.toggle("is-active", isCurrent);
    });
  }

  function renderPass() {
    const customer = getActiveCustomer();
    const progressText = String(customer.stamps) + " / " + String(MAX_STAMPS);
    dom.headerStampPill.textContent = progressText;
    dom.passProgressPill.textContent = progressText;
    dom.passSubtitle.textContent = getProgressSubtitle(customer.stamps);

    dom.passCustomerName.textContent = customer.name;
    dom.passCustomerPhone.textContent = customer.phone || "0770 ••• ••••";
    dom.qrCodeLabel.textContent = customer.code;

    if (document.activeElement !== dom.editNameInput) {
      dom.editNameInput.value = customer.name;
    }
    if (document.activeElement !== dom.editPhoneInput) {
      dom.editPhoneInput.value = customer.phone;
    }

    renderQrCode(customer.id + "|" + customer.code + "|" + customer.phone + "|" + String(customer.stamps));

    const frag = document.createDocumentFragment();
    for (let i = 1; i <= MAX_STAMPS; i += 1) {
      const isStamped = i <= customer.stamps;
      const isReward = i === MAX_STAMPS;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "stamp-btn";
      if (isStamped) btn.classList.add("is-stamped");
      if (isReward) btn.classList.add("is-reward");
      if (i === lastPoppedIndex) btn.classList.add("is-pop");
      btn.setAttribute("aria-pressed", isStamped ? "true" : "false");
      btn.setAttribute(
        "aria-label",
        isReward
          ? "الختم 6: الهدية المجانية"
          : "الختم " + String(i) + (isStamped ? " مكتمل" : " غير مكتمل")
      );

      if (isReward) {
        btn.appendChild(createGiftSvg());
        const cap = document.createElement("span");
        cap.className = "stamp-caption";
        cap.textContent = isStamped ? "مجاناً!" : "6 • هدية";
        btn.appendChild(cap);
      } else if (isStamped) {
        btn.appendChild(createCheckSvg());
        const cap = document.createElement("span");
        cap.className = "stamp-caption";
        cap.textContent = "زيارة " + String(i);
        btn.appendChild(cap);
      } else {
        const num = document.createElement("span");
        num.className = "stamp-num";
        num.textContent = String(i);
        const cap = document.createElement("span");
        cap.className = "stamp-caption";
        cap.textContent = "اضغط للختم";
        btn.appendChild(num);
        btn.appendChild(cap);
      }

      btn.addEventListener("click", () => {
        if (i === customer.stamps) {
          setCustomerStamps(customer.id, i - 1);
        } else {
          setCustomerStamps(customer.id, i);
        }
      });

      frag.appendChild(btn);
    }

    dom.stampsGrid.replaceChildren(frag);
    dom.rewardBanner.hidden = customer.stamps < MAX_STAMPS;
    dom.btnPassStamp.disabled = false;
    dom.btnPassStamp.textContent =
      customer.stamps >= MAX_STAMPS ? "صرف الهدية والبدء من جديد" : "محاكاة زيارة جديدة (+1)";
    lastPoppedIndex = -1;
  }

  function renderGeo() {
    const { radiusMeters, customerPos, soundEnabled } = state.geo;
    const { carX, radiusPx, distMeters, isInside } = computeGeo(customerPos, radiusMeters);

    dom.geoRadiusSlider.value = String(radiusMeters);
    dom.geoRadiusValue.textContent = String(radiusMeters) + "m";
    dom.geoPosSlider.value = String(customerPos);
    dom.geoPosValue.textContent = String(customerPos) + "%";

    dom.geoZoneCircle.setAttribute("r", radiusPx.toFixed(1));
    dom.geoZonePulse.setAttribute("r", radiusPx.toFixed(1));
    dom.geoZoneCircle.classList.toggle("is-triggered", isInside);
    dom.mapRadiusBadge.textContent = "نطاق الزون: " + String(radiusMeters) + "m";

    dom.geoCustomerGroup.setAttribute("transform", "translate(" + carX.toFixed(1) + " " + String(LANE_Y) + ")");
    dom.geoDistanceLine.setAttribute("x2", carX.toFixed(1));
    dom.geoDistanceLine.setAttribute("y2", String(LANE_Y));

    dom.geoDistanceText.textContent = String(distMeters) + "m";
    dom.geoStatusPill.textContent = isInside ? "داخل الزون!" : "خارج الزون";
    dom.geoStatusPill.classList.toggle("is-inside", isInside);
    dom.geoStatusPill.classList.toggle("is-outside", !isInside);

    dom.geoLaneHint.hidden = radiusMeters >= 185;

    dom.btnSoundToggle.setAttribute("aria-pressed", soundEnabled ? "true" : "false");
    dom.soundIcon.textContent = soundEnabled ? "🔊" : "🔇";

    if (document.activeElement !== dom.geoMsgInput) {
      dom.geoMsgInput.value = getNotificationText();
    }
  }

  function renderCashier() {
    const active = getActiveCustomer();
    dom.cashierActiveName.textContent = active.name;
    dom.cashierActivePhone.textContent = active.phone || "0770 ••• ••••";
    dom.cashierActiveCount.textContent = String(active.stamps) + " / " + String(MAX_STAMPS);
    dom.cashierActiveStatus.textContent = active.stamps >= MAX_STAMPS ? "هدية جاهزة" : "زيارات";

    const dotsFrag = document.createDocumentFragment();
    for (let i = 1; i <= MAX_STAMPS; i += 1) {
      const dot = document.createElement("span");
      dot.className = "mini-dot";
      if (i <= active.stamps) dot.classList.add("is-filled");
      if (i === MAX_STAMPS) dot.classList.add("is-gift");
      dotsFrag.appendChild(dot);
    }
    dom.cashierMiniDots.replaceChildren(dotsFrag);

    const ready = active.stamps >= MAX_STAMPS;
    dom.btnCashierRedeem.classList.toggle("is-ready", ready);
    dom.btnCashierRedeem.textContent = ready
      ? "صرف الهدية الآن! (السادسة مجاناً)"
      : "صرف الهدية / تصفير البطاقة";

    dom.kpiActiveCards.textContent = String(state.stats.activeCards);
    dom.kpiReturningWeek.textContent = String(state.stats.returningThisWeek);
    dom.kpiRewardsRedeemed.textContent = String(state.stats.rewardsRedeemed);

    const listFrag = document.createDocumentFragment();
    state.customers.forEach((c) => {
      const li = document.createElement("li");
      li.className = "customer-row";
      if (c.id === active.id) li.classList.add("is-selected");

      const selectBtn = document.createElement("button");
      selectBtn.type = "button";
      selectBtn.className = "row-select-btn";

      const info = document.createElement("span");
      info.className = "row-info";
      const nameEl = document.createElement("span");
      nameEl.className = "row-name";
      nameEl.textContent = c.name;
      const phoneEl = document.createElement("span");
      phoneEl.className = "row-phone";
      phoneEl.setAttribute("dir", "ltr");
      phoneEl.textContent = c.phone;
      info.appendChild(nameEl);
      info.appendChild(phoneEl);

      const pill = document.createElement("span");
      pill.className = "row-pill";
      if (c.stamps >= MAX_STAMPS) pill.classList.add("is-ready");
      pill.textContent = String(c.stamps) + "/" + String(MAX_STAMPS);

      selectBtn.appendChild(info);
      selectBtn.appendChild(pill);
      selectBtn.addEventListener("click", () => {
        state.activeCustomerId = c.id;
        saveState();
        renderAll();
        showToast("تم اختيار: " + c.name);
      });

      const quickBtn = document.createElement("button");
      quickBtn.type = "button";
      quickBtn.className = "row-stamp-btn";
      quickBtn.textContent = c.stamps >= MAX_STAMPS ? "✓" : "+1";
      quickBtn.setAttribute("aria-label", "إضافة ختم لـ " + c.name);
      quickBtn.addEventListener("click", () => {
        state.activeCustomerId = c.id;
        if (c.stamps >= MAX_STAMPS) {
          redeemCustomer(c.id);
        } else {
          stampCustomer(c.id);
        }
      });

      li.appendChild(selectBtn);
      li.appendChild(quickBtn);
      listFrag.appendChild(li);
    });

    dom.cashierCustomerList.replaceChildren(listFrag);
  }

  function renderAll() {
    renderTabs();
    renderPass();
    renderGeo();
    renderCashier();
  }

  // State Mutations
  function setCustomerStamps(customerId, nextValue) {
    const customer = state.customers.find((c) => c.id === customerId);
    if (!customer) return;
    const prev = customer.stamps;
    const clamped = clampInt(nextValue, 0, MAX_STAMPS, prev);
    if (clamped === prev) return;

    customer.stamps = clamped;
    if (clamped > prev) {
      lastPoppedIndex = clamped;
      state.stats.returningThisWeek += 1;
      if (clamped === MAX_STAMPS) {
        spawnConfetti();
        showToast("مبروك! " + customer.name + " كمل 6/6 — السادسة مجاناً!");
      } else {
        showToast("تمت إضافة ختم (" + String(clamped) + "/" + String(MAX_STAMPS) + ")");
      }
    }
    saveState();
    renderAll();
  }

  function stampCustomer(customerId) {
    const customer = state.customers.find((c) => c.id === customerId);
    if (!customer) return;
    if (customer.stamps >= MAX_STAMPS) {
      showToast("البطاقة مكتملة! اضغط صرف الهدية لتصفيرها.");
      return;
    }
    setCustomerStamps(customerId, customer.stamps + 1);
  }

  function redeemCustomer(customerId) {
    const customer = state.customers.find((c) => c.id === customerId);
    if (!customer) return;
    const wasReady = customer.stamps >= MAX_STAMPS;
    customer.stamps = 0;
    if (wasReady) {
      state.stats.rewardsRedeemed += 1;
      showToast("تم صرف الهدية لـ " + customer.name + " وتصفير البطاقة");
    } else {
      showToast("تم تصفير بطاقة " + customer.name);
    }
    saveState();
    renderAll();
  }

  function updateGeoPosition(nextPos, allowTrigger) {
    state.geo.customerPos = clampInt(nextPos, 0, 100, state.geo.customerPos);
    const { isInside } = computeGeo(state.geo.customerPos, state.geo.radiusMeters);
    renderGeo();

    if (allowTrigger && !wasInsideZone && isInside) {
      playChime();
      showPushBanner(getNotificationText());
    }
    wasInsideZone = isInside;
  }

  function stopDriveAnimation() {
    if (driveRafId !== null) {
      window.cancelAnimationFrame(driveRafId);
      driveRafId = null;
    }
    dom.btnSimulateDrive.disabled = false;
    dom.btnSimulateDrive.textContent = "جرّب مرور الزبون بالشارع";
  }

  function startDriveSimulation() {
    stopDriveAnimation();

    if (prefersReducedMotion()) {
      updateGeoPosition(2, false);
      updateGeoPosition(50, true);
      saveState();
      return;
    }

    dom.btnSimulateDrive.disabled = true;
    dom.btnSimulateDrive.textContent = "الزبون ده يمر بالشارع...";
    wasInsideZone = false;
    updateGeoPosition(0, false);

    const startTime = performance.now();
    const duration = 4200;

    function tick(now) {
      const progress = Math.min(1, (now - startTime) / duration);
      // Smooth ease-in-out
      const eased = progress < 0.5 ? 2 * progress * progress : 1 - Math.pow(-2 * progress + 2, 2) / 2;
      const pos = Math.round(eased * 100);
      updateGeoPosition(pos, true);

      if (progress < 1) {
        driveRafId = window.requestAnimationFrame(tick);
      } else {
        driveRafId = null;
        dom.btnSimulateDrive.disabled = false;
        dom.btnSimulateDrive.textContent = "إعادة مرور الزبون بالشارع";
        saveState();
      }
    }

    driveRafId = window.requestAnimationFrame(tick);
  }

  // Event Wiring
  function bindEvents() {
    dom.pushBanner.addEventListener("click", hidePushBanner);

    dom.tabButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activeTab = btn.dataset.tab;
        saveState();
        renderTabs();
        if (state.activeTab === "geo") renderGeo();
      });
    });

    // Tab 1 actions
    dom.btnPassStamp.addEventListener("click", () => {
      const active = getActiveCustomer();
      if (active.stamps >= MAX_STAMPS) {
        redeemCustomer(active.id);
      } else {
        stampCustomer(active.id);
      }
    });

    dom.editNameInput.addEventListener("input", () => {
      const active = getActiveCustomer();
      active.name = dom.editNameInput.value.trim() || "زبون جبن وزيتون";
      saveState();
      dom.passCustomerName.textContent = active.name;
      renderCashier();
    });

    dom.editPhoneInput.addEventListener("input", () => {
      const active = getActiveCustomer();
      active.phone = dom.editPhoneInput.value;
      saveState();
      dom.passCustomerPhone.textContent = active.phone || "0770 ••• ••••";
      renderQrCode(active.id + "|" + active.code + "|" + active.phone + "|" + String(active.stamps));
      renderCashier();
    });

    // Wallet modal
    dom.btnWalletModal.addEventListener("click", () => {
      dom.walletModal.hidden = false;
      dom.btnCloseModal.focus();
    });

    dom.btnCloseModal.addEventListener("click", () => {
      dom.walletModal.hidden = true;
    });

    dom.walletModal.addEventListener("click", (evt) => {
      if (evt.target === dom.walletModal) {
        dom.walletModal.hidden = true;
      }
    });

    document.addEventListener("keydown", (evt) => {
      if (evt.key === "Escape" && !dom.walletModal.hidden) {
        dom.walletModal.hidden = true;
      }
    });

    dom.walletSaveBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const label = btn.getAttribute("data-wallet") || "المحفظة";
        dom.walletModal.hidden = true;
        showToast("معاينة تجريبية: جاهزة للحفظ في " + label);
      });
    });

    // Tab 2 actions
    dom.geoRadiusSlider.addEventListener("input", () => {
      state.geo.radiusMeters = clampInt(dom.geoRadiusSlider.value, 100, 350, 200);
      const { isInside } = computeGeo(state.geo.customerPos, state.geo.radiusMeters);
      renderGeo();
      if (!wasInsideZone && isInside) {
        playChime();
        showPushBanner(getNotificationText());
      }
      wasInsideZone = isInside;
      saveState();
    });

    dom.geoPosSlider.addEventListener("input", () => {
      stopDriveAnimation();
      updateGeoPosition(dom.geoPosSlider.value, true);
      saveState();
    });

    dom.btnSimulateDrive.addEventListener("click", startDriveSimulation);

    dom.btnSoundToggle.addEventListener("click", () => {
      state.geo.soundEnabled = !state.geo.soundEnabled;
      saveState();
      renderGeo();
      showToast(state.geo.soundEnabled ? "تم تشغيل صوت الإشعار" : "تم كتم صوت الإشعار");
    });

    dom.geoMsgInput.addEventListener("input", () => {
      state.geo.customMessage = dom.geoMsgInput.value;
      saveState();
      if (!dom.pushBanner.hidden) {
        dom.pushBannerText.textContent = getNotificationText();
      }
    });

    dom.btnResetMsg.addEventListener("click", () => {
      state.geo.customMessage = "";
      dom.geoMsgInput.value = getDynamicMessage(getActiveCustomer().stamps);
      saveState();
      showToast("تم ضبط النص التلقائي حسب عدد الأختام");
    });

    dom.presetChips.forEach((chip) => {
      chip.addEventListener("click", () => {
        const key = chip.getAttribute("data-preset");
        if (key && PRESET_MESSAGES[key]) {
          state.geo.customMessage = PRESET_MESSAGES[key];
          dom.geoMsgInput.value = state.geo.customMessage;
          saveState();
          playChime();
          showPushBanner(state.geo.customMessage);
        }
      });
    });

    // Tab 3 actions
    dom.btnCashierStamp.addEventListener("click", () => {
      stampCustomer(getActiveCustomer().id);
    });

    dom.btnCashierRedeem.addEventListener("click", () => {
      redeemCustomer(getActiveCustomer().id);
    });
  }

  bindEvents();
  renderAll();
})();
