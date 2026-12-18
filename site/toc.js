// The sidebar. On a wide window the commands beside the first words are shown until they are hidden, and the
// browser keeps that choice for the next page. On a narrow one the whole sidebar opens over the page and closes
// when a link is followed or Escape is pressed. The command in view is marked, and the commands can be filtered.
// The state is `data-toc` on <html>, open or closed; style.css decides what closed hides at each width.
import { hideUnmatched, rowsOf } from "./match.js";

const root = document.documentElement;
const header = document.querySelector("header");
const toggle = document.getElementById("toc-toggle");
const toc = document.getElementById("toc");
// The width at which style.css lays the sidebar over the page.
const narrow = matchMedia("(max-width: 60rem)");
const KEY = "urx-toc";

const remembered = () => {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
};

function remember(value) {
  try {
    localStorage.setItem(KEY, value);
  } catch {
    // A browser that keeps nothing shows the commands on each page.
  }
}

const isOpen = () => root.dataset.toc === "open";

function show(open) {
  root.dataset.toc = open ? "open" : "closed";
  toggle.setAttribute("aria-expanded", String(open));
}

const settle = () => show(!narrow.matches && remembered() !== "closed");
settle();
narrow.addEventListener("change", settle);

const links = new Map([...toc.querySelectorAll(".topics a")].map((link) => [link.hash.slice(1), link]));
const input = document.getElementById("toc-words");
let marked = null;

toggle.addEventListener("click", () => {
  const open = !isOpen();
  show(open);
  if (open) follow();
  if (!narrow.matches) remember(open ? "open" : "closed");
  // Opened over the page, the sidebar takes the focus: on the command in view, or on the filter that hides it.
  else if (open) (marked === null ? toc.querySelector('[aria-current="page"]') : marked.parentElement.hidden ? input : marked).focus();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && narrow.matches && isOpen()) {
    show(false);
    toggle.focus();
  }
});

toc.addEventListener("click", (event) => {
  if (narrow.matches && event.target.closest("a") !== null) show(false);
});

// Opened over the page, the sidebar closes when the focus or a press leaves it for the page it covers.
function leave(event) {
  if (narrow.matches && isOpen() && !toc.contains(event.target) && !header.contains(event.target)) show(false);
}
document.addEventListener("focusin", leave);
document.addEventListener("pointerdown", leave);

if (input !== null) {
  const rows = rowsOf(toc.querySelectorAll(".topics li"));
  const none = document.getElementById("toc-none");
  const filter = () => {
    none.hidden = hideUnmatched(rows, input.value) > 0;
  };
  input.addEventListener("input", filter);
  // A browser can bring the typed words back with the page.
  window.addEventListener("pageshow", filter);
}

const main = document.querySelector("main");
const sections = [...main.querySelectorAll(":scope > section[id]")];
// Where the reader is: what of the page is at a line a little below the header, and how far its top is from the
// window's. A change of width moves the page under the reader, and the browser keeps no place when the sidebar leaves
// or joins the page's flow, so it is kept here.
let place = null;

function mark(id) {
  // A command's own anchor is marked by the section that holds it.
  const link = links.get(document.getElementById(id)?.closest("section[id]")?.id);
  if (link === undefined || link === marked) return;
  marked?.removeAttribute("aria-current");
  link.setAttribute("aria-current", "location");
  marked = link;
  if (!toc.contains(document.activeElement)) link.scrollIntoView({ block: "nearest" });
}

function follow() {
  const line = header.getBoundingClientRect().bottom + 48;
  const { left, right } = main.getBoundingClientRect();
  // What is at the line in a section of the page, under anything that stays in place there (the index's filter).
  const at = document.elementsFromPoint((left + right) / 2, line).find((element) => element.closest("main > section") !== null);
  place = at === undefined ? null : { element: at, top: at.getBoundingClientRect().top };
  if (links.size === 0 || !isOpen()) return;
  // The command in view is the last whose top has passed the line. The sections are in page order: it is found by
  // halving.
  let low = 0;
  let high = sections.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (sections[middle].getBoundingClientRect().top <= line) low = middle;
    else high = middle - 1;
  }
  mark(sections[low].id);
}

const hashed = () => {
  try {
    return decodeURIComponent(location.hash.slice(1));
  } catch {
    return "";
  }
};

let waiting = false;
window.addEventListener("scroll", () => {
  if (!waiting) {
    requestAnimationFrame(() => {
      waiting = false;
      follow();
    });
  }
  waiting = true;
}, { passive: true });
window.addEventListener("resize", () => {
  if (place !== null) window.scrollBy(0, place.element.getBoundingClientRect().top - place.top);
});
follow();
if (links.size > 0) {
  mark(hashed() || sections[0].id);
  window.addEventListener("hashchange", () => mark(hashed()));
}
