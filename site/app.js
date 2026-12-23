// Tiny progressive enhancement: copy-to-clipboard for command snippets.
(() => {
  const buttons = document.querySelectorAll("[data-copy]");
  for (const button of buttons) {
    button.addEventListener("click", async () => {
      const text = button.getAttribute("data-copy") || "";
      let ok = false;
      try {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text);
          ok = true;
        }
      } catch {}
      if (!ok) {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        try { ok = document.execCommand("copy"); } catch {}
        ta.remove();
      }
      const original = button.dataset.label || button.textContent;
      button.dataset.label = original;
      button.textContent = ok ? "Copied" : "Copy failed";
      button.classList.toggle("copied", ok);
      window.setTimeout(() => {
        button.textContent = original;
        button.classList.remove("copied");
      }, 1800);
    });
  }
})();
