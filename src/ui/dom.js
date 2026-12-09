// Building page elements: one element with its class and text, for the pages that draw their lists.
export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// Wires a Copy button beside a readonly input; falls back to selecting the field when clipboard is unavailable.
export function wireCopy(button, input) {
  if (!button || !input) return;
  let timer = 0;
  const label = button.textContent || "Copy";
  button.addEventListener("click", async () => {
    input.select();
    try {
      await navigator.clipboard.writeText(input.value);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Selected";
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      button.textContent = label;
    }, 1500);
  });
}
