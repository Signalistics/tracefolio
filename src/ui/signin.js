// The sign-in page: sends the name and password to the API and, once signed in, goes where the server
// said to return to (data-next, already checked to be a path on this origin). A refusal shows the
// server's own message.

const form = document.getElementById("folio-signin");
const nameField = document.getElementById("folio-name");
const passwordField = document.getElementById("folio-password");
const error = document.getElementById("folio-signin-error");
const submit = form.querySelector("button[type=submit]");

function showError(message) {
  error.textContent = message;
  error.hidden = false;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  error.hidden = true;
  submit.disabled = true;
  try {
    const res = await fetch("/api/signin", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ name: nameField.value, password: passwordField.value }),
    });
    if (res.ok) {
      location.replace(form.dataset.next);
      return;
    }
    const data = await res.json().catch(() => null);
    showError(data && data.error ? data.error.message : `Sign-in failed (${res.status})`);
  } catch {
    showError("TraceFolio could not be reached; try again");
  } finally {
    submit.disabled = false;
  }
});

nameField.focus();
