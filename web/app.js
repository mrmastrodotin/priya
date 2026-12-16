/* ==========================================================================
   Priya — shared UI runtime
   Small helpers shared by the chat, memory and dashboard pages: JSON fetch
   with a real error path, toasts, status pill, and time formatting.
   ========================================================================== */

(function () {
  "use strict";

  var P = (window.Priya = window.Priya || {});

  P.$ = function (sel, root) {
    return (root || document).querySelector(sel);
  };

  P.$$ = function (sel, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(sel));
  };

  P.el = function (tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  };

  /* JSON fetch that never throws raw — returns {ok, status, data, error}. */
  P.api = function (path, options) {
    var opts = options || {};
    return fetch(path, opts).then(function (res) {
      return res
        .json()
        .catch(function () {
          return {};
        })
        .then(function (data) {
          if (!res.ok) {
            var msg = data && data.error ? data.error : "HTTP " + res.status;
            return { ok: false, status: res.status, data: data, error: msg };
          }
          return { ok: true, status: res.status, data: data, error: null };
        });
    }).catch(function () {
      return { ok: false, status: 0, data: null, error: "Cannot reach Priya. Check that the gateway is running, then try again." };
    });
  };

  /* ── toast ──────────────────────────────────────────────────────────── */

  function toastHost() {
    var host = document.querySelector(".toast-host");
    if (!host) {
      host = P.el("div", "toast-host");
      host.setAttribute("role", "status");
      host.setAttribute("aria-live", "polite");
      document.body.appendChild(host);
    }
    return host;
  }

  P.toast = function (message, kind) {
    var host = toastHost();
    var node = P.el("div", "toast" + (kind ? " toast--" + kind : ""), message);
    host.appendChild(node);
    requestAnimationFrame(function () {
      node.classList.add("is-visible");
    });
    setTimeout(function () {
      node.classList.remove("is-visible");
      setTimeout(function () {
        if (node.parentNode) node.parentNode.removeChild(node);
      }, 220);
    }, 2600);
  };

  /* ── status pill (brain / voice / socket) ───────────────────────────── */

  /* Render the /api/health result into a status pill. */
  P.paintHealth = function (pill) {
    if (!pill) return;
    var dot = pill.querySelector(".dot");
    var label = pill.querySelector("[data-status-text]");
    if (!dot || !label) return;

    P.api("/api/health").then(function (res) {
      if (!res.ok) {
        dot.className = "dot dot--down";
        label.textContent = "gateway offline";
        pill.title = "The gateway is not answering at " + (location.host || "127.0.0.1");
        return;
      }
      var h = res.data || {};
      var brain = h.ollama === "up";
      var voice = h.voice === "up";
      dot.className = "dot dot--" + (brain ? "ok" : "warn");
      label.textContent = brain ? "brain ready" : "brain offline";
      pill.title =
        "model: " + (h.model || "?") + " · voice: " + (voice ? "ready" : "down");
    });
  };

  /* ── formatting ─────────────────────────────────────────────────────── */

  /* Model ids arrive as "repo/name-Q4_K_M.gguf" — show the part a human
     recognises, keep the full string in the tooltip. */
  P.shortModel = function (name) {
    if (!name) return "—";
    var s = String(name).split("/").pop();
    s = s.replace(/\.(gguf|bin|safetensors|pt)$/i, "");
    s = s.replace(/[-_](IQ\d[\w]*|Q\d[\w]*|F16|F32|BF16|Q\d_K_[SM]|Q\d_K_[A-Z0-9]+)$/i, "");
    return s || String(name);
  };

  P.day = function (iso) {
    return String(iso || "").slice(0, 10);
  };

  P.clock = function (d) {
    var t = d instanceof Date ? d : new Date(d);
    if (isNaN(t.getTime())) return "";
    return t.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  };

  P.when = function (iso) {
    var t = new Date(iso);
    if (isNaN(t.getTime())) return P.day(iso);
    return (
      t.toLocaleDateString("en-IN", { day: "numeric", month: "short" }) +
      " · " +
      P.clock(t)
    );
  };

  /* ── current-page nav state ─────────────────────────────────────────── */

  P.markNav = function () {
    var path = location.pathname.replace(/\/$/, "") || "/";
    P.$$(".nav__link, .tabbar__link").forEach(function (link) {
      var href = link.getAttribute("href") || "";
      var target = href.split("?")[0];
      var active = target === path || (target === "/" && path === "/index.html");
      if (active) {
        link.setAttribute("aria-current", "page");
      } else {
        link.removeAttribute("aria-current");
      }
    });
  };

  document.addEventListener("DOMContentLoaded", function () {
    P.markNav();
  });
})();
