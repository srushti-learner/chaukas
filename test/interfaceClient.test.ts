import { readFileSync } from "node:fs";
import vm from "node:vm";
import { expect, test } from "vitest";

const source = readFileSync(new URL("../client/interface.js", import.meta.url), "utf8");

function fixture(reduce = false, rejectPlayback = false) {
  class Control extends EventTarget {
    attributes = new Map<string, string>();
    classes = new Set<string>();
    dataset: Record<string, string> = {};
    children: Control[] = [];
    hidden = false;
    inert = false;
    disabled = false;
    textContent = "";
    clicks = 0;
    scrollTop = 0;
    scrollPosition?: { top: number };
    classList = {
      toggle: (name: string, force: boolean) => { if (force) this.classes.add(name); else this.classes.delete(name); },
      contains: (name: string) => this.classes.has(name),
    };
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    getAttribute(name: string) { return this.attributes.get(name) ?? null; }
    hasAttribute(name: string) { return this.attributes.has(name); }
    focus() { document.activeElement = this; }
    click() { this.clicks++; this.dispatchEvent(new Event("click")); }
    getBoundingClientRect() { return { top: 100 }; }
    scrollTo(position: { top: number }) { this.scrollPosition = position; }
    querySelector(_selector: string): Control | null { return null; }
    querySelectorAll(_selector: string): Control[] { return []; }
  }
  class Details extends Control { open = false; }
  class Media extends EventTarget {
    constructor(public matches: boolean) { super(); }
    change(matches: boolean) { this.matches = matches; this.dispatchEvent(Object.assign(new Event("change"), { matches })); }
  }
  class Film extends Control {
    paused = false;
    error = null;
    playCalls = 0;
    pause() { this.paused = true; }
    async play() {
      this.playCalls++;
      if (rejectPlayback) { this.paused = true; throw new Error("Autoplay blocked"); }
      this.paused = false;
    }
  }
  const toggle = new Control(), main = new Control(), footer = new Control();
  const menu = new Control(), brand = new Control(), film = new Film(), filmToggle = new Control();
  const documents = new Details(), summary = new Control();
  const boardTabs = new Control(), boardDocuments = new Control(), documentsTab = new Control();
  documentsTab.dataset.panel = "documents";
  boardTabs.children = [documentsTab];
  documents.querySelector = () => summary;
  const links = Array.from({ length: 5 }, () => Object.assign(new Control(), { hash: "#knowledge-admin" }));
  menu.querySelector = () => links[0];
  menu.querySelectorAll = () => links;
  const elements = new Map<string, Control>([
    ["menu-toggle", toggle], ["mobileMenu", menu], ["application", main],
    ["safety-note", footer], ["film-toggle", filmToggle], ["knowledge-admin", documents],
    ["board-tabs", boardTabs], ["board-documents", boardDocuments],
  ]);
  const document = Object.assign(new EventTarget(), {
    activeElement: toggle, body: new Control(), hidden: false,
    getElementById: (id: string) => elements.get(id),
    querySelector: (selector: string) => selector === ".brand" ? brand : film,
    querySelectorAll: () => links,
  });
  const wide = new Media(false), reduced = new Media(reduce);
  vm.runInNewContext(source, {
    document, HTMLDetailsElement: Details,
    matchMedia: (query: string) => query.includes("901") ? wide : reduced,
  });
  function key(key: string, shiftKey = false) {
    const event = Object.assign(new Event("keydown", { cancelable: true }), { key, shiftKey });
    document.dispatchEvent(event);
    return event;
  }
  return { document, toggle, main, footer, menu, brand, links, documents, summary, boardDocuments, documentsTab, film, filmToggle, wide, reduced, key };
}

test("mobile menu isolates the workspace, wraps keyboard focus, and restores focus on Escape", () => {
  const ui = fixture();
  ui.toggle.dispatchEvent(new Event("click"));
  expect(ui.toggle.getAttribute("aria-expanded")).toBe("true");
  expect(ui.menu.inert).toBe(false);
  expect(ui.main.inert && ui.footer.inert && ui.brand.inert).toBe(true);
  expect(ui.document.activeElement).toBe(ui.links[0]);
  ui.links.at(-1)!.focus();
  expect(ui.key("Tab").defaultPrevented).toBe(true);
  expect(ui.document.activeElement).toBe(ui.toggle);
  ui.key("Tab", true);
  expect(ui.document.activeElement).toBe(ui.links.at(-1));
  ui.key("Escape");
  expect(ui.menu.inert).toBe(true);
  expect(ui.menu.getAttribute("aria-hidden")).toBe("true");
  expect(ui.main.inert || ui.footer.inert || ui.brand.inert).toBe(false);
  expect(ui.document.activeElement).toBe(ui.toggle);
});

test("menu navigation opens the requested document controls and moves focus; desktop resize dismisses the overlay", () => {
  const ui = fixture();
  ui.toggle.dispatchEvent(new Event("click"));
  ui.links[2].dispatchEvent(new Event("click", { cancelable: true }));
  expect(ui.documents.open).toBe(true);
  expect(ui.main.scrollPosition).toEqual({ top: -12, behavior: "smooth" });
  expect(ui.document.activeElement).toBe(ui.summary);
  expect(ui.menu.inert).toBe(true);
  ui.toggle.focus();
  ui.toggle.dispatchEvent(new Event("click"));
  ui.wide.change(true);
  expect(ui.toggle.getAttribute("aria-expanded")).toBe("false");
  expect(ui.document.activeElement).toBe(ui.brand);
});

test("cloud navigation opens the permitted plant tab and skips hidden menu links", () => {
  const ui = fixture();
  ui.document.body.classList.toggle("plant-demo", true);
  ui.links[0].hidden = true;
  ui.links[2].dataset.plantTab = "documents";
  ui.toggle.dispatchEvent(new Event("click"));
  expect(ui.document.activeElement).toBe(ui.links[1]);
  ui.links[2].dispatchEvent(new Event("click", { cancelable: true }));
  expect(ui.documentsTab.clicks).toBe(1);
  expect(ui.documents.open).toBe(false);
  expect(ui.document.activeElement).toBe(ui.boardDocuments);
  expect(ui.menu.inert).toBe(true);
});

test("film respects reduced motion and page visibility without overriding a manual pause", () => {
  const ui = fixture(true);
  expect(ui.film.paused).toBe(true);
  expect(ui.filmToggle.disabled).toBe(true);
  ui.reduced.change(false);
  expect(ui.film.paused).toBe(false);
  ui.document.hidden = true;
  ui.document.dispatchEvent(new Event("visibilitychange"));
  expect(ui.film.paused).toBe(true);
  ui.document.hidden = false;
  ui.document.dispatchEvent(new Event("visibilitychange"));
  expect(ui.film.paused).toBe(false);
  ui.filmToggle.dispatchEvent(new Event("click"));
  ui.document.dispatchEvent(new Event("visibilitychange"));
  expect(ui.film.paused).toBe(true);
  ui.reduced.change(true);
  expect(ui.film.paused).toBe(true);
});

test("blocked autoplay leaves an explicit play-film action", async () => {
  const ui = fixture(false, true);
  await Promise.resolve();
  expect(ui.filmToggle.textContent).toBe("Play film");
  expect(ui.filmToggle.disabled).toBe(false);
});
