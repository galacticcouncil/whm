import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

// The shared page helpers are browser code: give them the globals they touch, then load them.
const store = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
g.window = {};
g.document = { addEventListener() {} };
g.location = { pathname: "/transfers", search: "" };
g.sessionStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
};
const { listHref, rememberList, rowLink } = await import(
  new URL("../../public/shared/app.js", import.meta.url).href
);
const location = g.location as { pathname: string; search: string };

beforeEach(() => {
  store.clear();
  location.pathname = "/transfers";
  location.search = "";
});

test("a list with nothing remembered is its bare path", () => {
  assert.equal(listHref("/transfers"), "/transfers");
});

test("the breadcrumb leads back to the list's last filters", () => {
  location.search = "?status=pending&page=2";
  rememberList();
  assert.equal(listHref("/transfers"), "/transfers?status=pending&page=2");
});

test("an unfiltered list forgets the filters it had", () => {
  location.search = "?status=pending";
  rememberList();
  location.search = "";
  rememberList();
  assert.equal(listHref("/transfers"), "/transfers");
});

test("each list keeps its own filters", () => {
  location.search = "?status=pending";
  rememberList();
  location.pathname = "/orders";
  location.search = "?state=failed";
  rememberList();
  assert.equal(listHref("/transfers"), "/transfers?status=pending");
  assert.equal(listHref("/orders"), "/orders?state=failed");
});

test("without session storage the list is its bare path", () => {
  const saved = g.sessionStorage;
  g.sessionStorage = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("denied");
    },
  };
  try {
    rememberList();
    assert.equal(listHref("/transfers"), "/transfers");
  } finally {
    g.sessionStorage = saved;
  }
});

test("a row link is a real anchor to the detail page", () => {
  assert.equal(
    rowLink("/transfer/a&b", "Transfer details"),
    '<a class="row-link" href="/transfer/a&amp;b" aria-label="Transfer details"></a>',
  );
});
