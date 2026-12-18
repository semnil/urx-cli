// The index page's filter: keeps the commands whose words or description hold every word typed.
import { hideUnmatched, rowsOf } from "./match.js";

const input = document.getElementById("words");
const count = document.getElementById("count");
const sections = [...document.querySelectorAll("main > section")].map((section) => ({ section, rows: rowsOf(section.querySelectorAll("li")) }));
const total = sections.reduce((sum, { rows }) => sum + rows.length, 0);

function filter() {
  let shown = 0;
  for (const { section, rows } of sections) {
    const inSection = hideUnmatched(rows, input.value);
    section.hidden = inSection === 0;
    shown += inSection;
  }
  count.textContent = shown === 0 ? count.dataset.none : count.dataset.count.replace("{n}", shown).replace("{total}", total);
}

document.getElementById("filter").hidden = false;
input.addEventListener("input", filter);
// A browser can bring the typed words back with the page.
window.addEventListener("pageshow", filter);
