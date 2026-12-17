// The index page's filter: keeps the commands whose words or description hold every word typed.
// A Latin word is found where a word starts: `gain` is not in `again`.
const input = document.getElementById("words");
const count = document.getElementById("count");
const sections = [...document.querySelectorAll("main > section")].map((section) => ({
  section,
  rows: [...section.querySelectorAll("li")].map((row) => ({ row, text: row.textContent.toLowerCase() })),
}));
const total = sections.reduce((sum, { rows }) => sum + rows.length, 0);

const latin = /[a-z0-9]/;

function holds(text, word) {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
    if (!latin.test(word[0]) || !latin.test(text[at - 1] ?? "")) return true;
  }
  return false;
}

function filter() {
  const words = input.value.toLowerCase().split(/\s+/).filter((word) => word !== "");
  let shown = 0;
  for (const { section, rows } of sections) {
    let inSection = 0;
    for (const { row, text } of rows) {
      row.hidden = !words.every((word) => holds(text, word));
      if (!row.hidden) inSection += 1;
    }
    section.hidden = inSection === 0;
    shown += inSection;
  }
  count.textContent = shown === 0 ? count.dataset.none : count.dataset.count.replace("{n}", shown).replace("{total}", total);
}

document.getElementById("filter").hidden = false;
input.addEventListener("input", filter);
// A browser can bring the typed words back with the page.
window.addEventListener("pageshow", filter);
