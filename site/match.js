// The words filters match: a row is kept when its text holds every word typed.
// A Latin word is found where a word starts: `gain` is not in `again`.
const latin = /[a-z0-9]/;

function holds(text, word) {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
    if (!latin.test(word[0]) || !latin.test(text[at - 1] ?? "")) return true;
  }
  return false;
}

/** The rows a filter hides or shows, each with the text it is matched by. */
export const rowsOf = (elements) => [...elements].map((row) => ({ row, text: row.textContent.toLowerCase() }));

/** Hides the rows that do not hold every word of `typed`, and gives the number shown. */
export function hideUnmatched(rows, typed) {
  const words = typed.toLowerCase().split(/\s+/).filter((word) => word !== "");
  let shown = 0;
  for (const { row, text } of rows) {
    row.hidden = !words.every((word) => holds(text, word));
    if (!row.hidden) shown += 1;
  }
  return shown;
}
