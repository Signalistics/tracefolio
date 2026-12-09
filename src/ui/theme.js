// Applied synchronously in <head> before first paint to prevent a theme flash.
// Obsidian Studio defaults to dark unless the viewer explicitly chose light.
(() => {
  try {
    const saved = localStorage.getItem("folio-theme");
    document.documentElement.dataset.theme = saved === "light" ? "light" : "dark";
  } catch {
    document.documentElement.dataset.theme = "dark";
  }
})();
