/* Cloudflare Turnstile 人機驗證（投稿用）
 * index.html 的 window.TURNSTILE_SITE_KEY 有填才會啟用；留空則跳過。
 * 使用「必要時才顯示」模式：大多數訪客看不到任何東西，
 * 只有被判定可疑時，畫面下方才會出現一個驗證框讓訪客點一下。
 */

(function () {
  if (window.FifiTurnstile) return;

  const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  const TIMEOUT_MS = 120000;
  let scriptPromise = null;

  function siteKey() {
    return String(window.TURNSTILE_SITE_KEY || "").trim();
  }

  function enabled() {
    return Boolean(siteKey());
  }

  function loadScript() {
    if (window.turnstile) return Promise.resolve();
    if (!scriptPromise) {
      scriptPromise = new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = SCRIPT_SRC;
        s.async = true;
        s.onload = () => resolve();
        s.onerror = () => {
          scriptPromise = null;
          reject(new Error("人機驗證載入失敗，請檢查網路後再試"));
        };
        document.head.appendChild(s);
      });
    }
    return scriptPromise;
  }

  function createBox() {
    const box = document.createElement("div");
    box.className = "fifiTurnstileBox";
    box.style.cssText = [
      "position:fixed",
      "left:50%",
      "bottom:24px",
      "transform:translateX(-50%)",
      "z-index:2147483000",
    ].join(";");
    document.body.appendChild(box);
    return box;
  }

  /** 取得一次性驗證 token；未啟用時回傳空字串。 */
  async function getToken() {
    if (!enabled()) return "";
    await loadScript();

    return new Promise((resolve, reject) => {
      const box = createBox();
      let widgetId = null;
      let settled = false;

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        setTimeout(() => {
          try {
            if (widgetId !== null) window.turnstile.remove(widgetId);
          } catch {}
          box.remove();
        }, 0);
        fn(value);
      };

      const timer = setTimeout(
        () => finish(reject, new Error("人機驗證逾時，請再試一次")),
        TIMEOUT_MS
      );

      try {
        widgetId = window.turnstile.render(box, {
          sitekey: siteKey(),
          appearance: "interaction-only",
          language: "zh-tw",
          callback: (token) => finish(resolve, token),
          "error-callback": () => {
            finish(reject, new Error("人機驗證失敗，請重新整理頁面後再試"));
            return true;
          },
          "expired-callback": () => finish(reject, new Error("人機驗證已過期，請再試一次")),
        });
      } catch (err) {
        finish(reject, new Error("人機驗證無法啟動，請重新整理頁面後再試"));
      }
    });
  }

  window.FifiTurnstile = { enabled, getToken };
})();
