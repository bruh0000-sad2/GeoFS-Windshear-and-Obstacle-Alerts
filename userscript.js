// ==UserScript==
// @name         GeoFS Windshear + Terrain/Obstacle Radar (Split)
// @namespace    geofs-windshear-obstacle
// @version      1.3.0
// @description  Windshear + split obstacle alerts (ahead vs pull-up) with real audio
// @author       Grok
// @match        https://www.geo-fs.com/geofs.php*
// @match        https://*.geo-fs.com/geofs.php*
// @grant        none
// @run-at       document-end
// ==/UserScript==

(function () {
  "use strict";

  // ========== AUDIO ==========
  const SOUNDS = {
    // Critical only
    pullUp: "https://bruh0000-sad2.github.io/GeoFS-Windshear-and-Obstacle-Alerts/a380-obstacle-ahead-pull-up.wav",
    windshear: "https://bruh0000-sad2.github.io/GeoFS-Windshear-and-Obstacle-Alerts/airbus-windshear-wind-air.wav"
  };

  const audio = {
    pullUp: new Audio(SOUNDS.pullUp),
    windshear: new Audio(SOUNDS.windshear)
  };

  audio.pullUp.preload = "auto";
  audio.windshear.preload = "auto";
  audio.pullUp.volume = 1.0;
  audio.windshear.volume = 1.0;

  // ========== CONFIG ==========
  const CONFIG = {
    lookAheadDistances: [300, 600, 1000, 1600, 2500], // m
    sampleAngles: [-25, -15, -8, 0, 8, 15, 25],

    // Split thresholds (feet of clearance)
    obstacleClearanceFt: 350,   // mild: "Obstacle ahead"
    criticalClearanceFt: 180,   // critical: play pull-up WAV

    minAglFt: 80,

    windshearVsDeltaFpm: 1200,
    windshearCheckIntervalMs: 400,

    cooldownMs: {
      obstacle: 4500,   // mild
      pullup: 3500,     // critical
      windshear: 7000
    },

    useCollidableObjects: true,
    artificialRadiusM: 2200,

    // Prefer artificial landmarks over pure natural terrain when both exist
    preferArtificial: true
  };

  // ========== STATE ==========
  let lastCall = { obstacle: 0, pullup: 0, windshear: 0 };
  let prevVs = null;
  let prevTime = 0;

  // ========== HELPERS ==========
  function playWav(type) {
    const now = Date.now();
    if (now - lastCall[type] < CONFIG.cooldownMs[type]) return false;
    lastCall[type] = now;

    const sound = audio[type];
    if (!sound) return false;
    try {
      sound.currentTime = 0;
      sound.play().catch(() => {});
      return true;
    } catch (e) {
      return false;
    }
  }

  function speak(text, key) {
    if (!window.speechSynthesis) return;
    const now = Date.now();
    if (now - lastCall[key] < CONFIG.cooldownMs[key]) return;
    lastCall[key] = now;

    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.15;
    u.pitch = 1.0;
    u.volume = 1.0;
    speechSynthesis.speak(u);
  }

  function getAircraft() {
    return window.geofs && geofs.aircraft && geofs.aircraft.instance
      ? geofs.aircraft.instance
      : null;
  }

  function getAnim() {
    return window.geofs && geofs.animation && geofs.animation.values
      ? geofs.animation.values
      : null;
  }

  function deg2rad(d) {
    return (d * Math.PI) / 180;
  }

  function destPoint(lat, lon, distanceM, bearingDeg) {
    const R = 6371000;
    const δ = distanceM / R;
    const θ = deg2rad(bearingDeg);
    const φ1 = deg2rad(lat);
    const λ1 = deg2rad(lon);

    const φ2 = Math.asin(
      Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ)
    );
    const λ2 =
      λ1 +
      Math.atan2(
        Math.sin(θ) * Math.sin(δ) * Math.cos(φ1),
        Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2)
      );

    return [(φ2 * 180) / Math.PI, (λ2 * 180) / Math.PI];
  }

  function getGroundAltMeters(lat, lon) {
    try {
      if (typeof geofs.getGroundAltitude === "function") {
        const r = geofs.getGroundAltitude([lat, lon]);
        if (r && r.location && typeof r.location[2] === "number") {
          return r.location[2];
        }
      }
    } catch (e) {}
    return null;
  }

  function getNearbyArtificialObstacles(acLat, acLon) {
    const hits = [];
    if (!CONFIG.useCollidableObjects) return hits;

    try {
      const list =
        (geofs.objects && geofs.objects.collidableObjectList) ||
        (geofs.objects && geofs.objects.objectList) ||
        [];

      for (let i = 0; i < list.length; i++) {
        const obj = list[i];
        if (!obj) continue;

        let olat, olon, oalt;
        if (obj.location) {
          olat = obj.location[0];
          olon = obj.location[1];
          oalt = obj.location[2] || 0;
        } else if (obj.model && obj.model._model && obj.model._model._apiLla) {
          const lla = obj.model._model._apiLla;
          olat = lla[0];
          olon = lla[1];
          oalt = lla[2] || 0;
        } else if (obj.options && obj.options.location) {
          olat = obj.options.location[0];
          olon = obj.options.location[1];
          oalt = obj.options.location[2] || 0;
        } else {
          continue;
        }

        const dLat = (olat - acLat) * 111320;
        const dLon = (olon - acLon) * 111320 * Math.cos(deg2rad(acLat));
        const dist = Math.sqrt(dLat * dLat + dLon * dLon);
        if (dist > CONFIG.artificialRadiusM) continue;

        const height = (obj.thickness || obj.height || 40) + oalt;
        hits.push({ dist, height, lat: olat, lon: olon, artificial: true });
      }
    } catch (e) {}
    return hits;
  }

  // ========== MAIN LOGIC (SPLIT) ==========
  function checkTerrainAndObstacles() {
    const ac = getAircraft();
    const anim = getAnim();
    if (!ac || !anim || !ac.llaLocation) return;

    const lat = ac.llaLocation[0];
    const lon = ac.llaLocation[1];
    const altM = ac.llaLocation[2];
    const heading = anim.heading || anim.heading360 || 0;
    const aglFt =
      (anim.haglFeet !== undefined
        ? anim.haglFeet
        : (altM - (anim.groundElevation || 0)) * 3.28084) || 0;

    if (aglFt < CONFIG.minAglFt || anim.groundContact) return;

    let closestClearanceFt = Infinity;
    let closestDist = Infinity;
    let isArtificial = false;

    // 1) Terrain samples
    for (const dist of CONFIG.lookAheadDistances) {
      for (const ang of CONFIG.sampleAngles) {
        const bearing = heading + ang;
        const [tLat, tLon] = destPoint(lat, lon, dist, bearing);
        const gnd = getGroundAltMeters(tLat, tLon);
        if (gnd === null) continue;

        const clearanceFt = (altM - gnd) * 3.28084;
        if (clearanceFt < closestClearanceFt) {
          closestClearanceFt = clearanceFt;
          closestDist = dist;
          isArtificial = false;
        }
      }
    }

    // 2) Artificial / buildings (preferred when closer or same threat)
    const arts = getNearbyArtificialObstacles(lat, lon);
    for (const o of arts) {
      const dLat = (o.lat - lat) * 111320;
      const dLon = (o.lon - lon) * 111320 * Math.cos(deg2rad(lat));
      const bearingTo = (Math.atan2(dLon, dLat) * 180) / Math.PI;
      let delta = ((bearingTo - heading + 540) % 360) - 180;
      if (Math.abs(delta) > 40) continue; // not in front sector

      const clearanceFt = (altM - o.height) * 3.28084;

      if (
        clearanceFt < closestClearanceFt ||
        (CONFIG.preferArtificial && clearanceFt < CONFIG.obstacleClearanceFt && o.dist < closestDist)
      ) {
        closestClearanceFt = clearanceFt;
        closestDist = o.dist;
        isArtificial = true;
      }
    }

    // ----- SPLIT CALLOUTS -----
    if (closestClearanceFt < CONFIG.criticalClearanceFt) {
      // Critical → real A380 pull-up sound
      playWav("pullUp");
    } else if (closestClearanceFt < CONFIG.obstacleClearanceFt) {
      // Milder → "Obstacle ahead" (TTS until you add a dedicated WAV)
      // Only shout "obstacle" for artificial when preferArtificial is on;
      // pure natural terrain still gets a mild terrain-style call.
      if (isArtificial || !CONFIG.preferArtificial) {
        speak("Obstacle ahead", "obstacle");
      } else {
        speak("Terrain ahead", "obstacle");
      }
    }
  }

  function checkWindshear() {
    const anim = getAnim();
    if (!anim) return;

    const vs = anim.verticalSpeed || anim.climbrate || 0;
    let vsFpm = vs;
    if (Math.abs(vs) < 50) vsFpm = vs * 196.85;

    const now = Date.now();
    if (prevVs !== null && now - prevTime < 2000) {
      const delta = Math.abs(vsFpm - prevVs);
      if (delta > CONFIG.windshearVsDeltaFpm && !anim.groundContact) {
        playWav("windshear");
      }
    }
    prevVs = vsFpm;
    prevTime = now;
  }

  // ========== BOOT ==========
  function waitForGeoFS() {
    if (
      window.geofs &&
      geofs.aircraft &&
      geofs.aircraft.instance &&
      geofs.animation &&
      geofs.animation.values
    ) {
      console.log("[GeoFS Radar] Ready – split obstacle logic active");
      setInterval(checkTerrainAndObstacles, 700);
      setInterval(checkWindshear, CONFIG.windshearCheckIntervalMs);
    } else {
      setTimeout(waitForGeoFS, 800);
    }
  }

  function addHud() {
    if (document.getElementById("geofs-ws-radar-hud")) return;
    const d = document.createElement("div");
    d.id = "geofs-ws-radar-hud";
    d.style.cssText = `
      position: fixed; bottom: 12px; left: 12px; z-index: 99999;
      background: rgba(0,0,0,0.7); color: #0f0; font: 12px monospace;
      padding: 6px 10px; border-radius: 6px; pointer-events: none;
      border: 1px solid #0a0;
    `;
    d.textContent = "WS + Obstacle Radar (split) ON";
    document.body.appendChild(d);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      waitForGeoFS();
      setTimeout(addHud, 3000);
    });
  } else {
    waitForGeoFS();
    setTimeout(addHud, 3000);
  }
})();
