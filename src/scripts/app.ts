import type { PopularPayload } from "../../worker/popular";
import type { DecodeResult } from "../../worker/schema";
// The API's own length limit, and the rule it uses for direction "auto".
import { type Direction, MAX_INPUT_CHARS, detectDirection } from "../../worker/text";
import { TIMED_OUT, errorMessage, failureCode, isPunctuationOnly, msLeft, raceTimeout } from "./page-rules";

type Style = keyof DecodeResult["renderings"];

const POPULAR_LIST_NAME: Record<Direction, string> = { "en-ko": "영어 표현", "ko-en": "한국어 표현" };
const POPULAR_NOTE = "많이 찾은 순서예요. 누르면 바로 디코드해요.";
// No expression has reached POPULAR_MIN_COUNT this month yet (the first days of a month, or a quiet site).
const POPULAR_EMPTY = "아직 집계 중이에요. 여러 번 찾은 표현이 생기면 여기에 올라와요.";
// In the side column on wide screens each list shows this many until "10위까지 보기", so the column
// isn't much taller than the decoder beside it. Phones always show all (they scroll sideways).
const POPULAR_PREVIEW = 5;
const POPULAR_MORE = { closed: "10위까지 보기", open: "접기" };

const STYLES: Style[] = ["formal", "casual", "meme"];

// Result labels follow the reader's language: en-ko results are read in Korean, ko-en in English.
const LABELS = {
  ko: {
    formal: "격식",
    casual: "캐주얼",
    meme: "밈",
    terms: "표현 풀이",
    origin: "유래",
    approx: "딱 맞는 밈은 없어서 가장 가까운 유행 표현이에요.",
    copy: (s: string) => `${s} 표현 복사`,
    copied: "복사됨",
  },
  en: {
    formal: "Formal",
    casual: "Casual",
    meme: "Meme",
    terms: "Expressions",
    origin: "Origin",
    approx: "No exact meme match, so this is the closest trending expression.",
    copy: (s: string) => `Copy ${s.toLowerCase()} version`,
    copied: "Copied",
  },
};

const TURNSTILE_HINT = "사람인지 확인이 필요해요. 위의 체크박스를 눌러 주세요.";
// The Turnstile script didn't load at all: usually an ad or tracker blocker on challenges.cloudflare.com.
const TURNSTILE_BLOCKED =
  "사람 확인 도구(Cloudflare Turnstile)를 불러오지 못했어요. 광고 차단기나 추적 방지 기능이 막고 있을 수 있어요. 이 사이트에서 끄고 다시 시도해 주세요.";
// The script is still loading after TURNSTILE_LOAD_MS: a network that holds the connection open.
const TURNSTILE_SLOW =
  "사람 확인 도구(Cloudflare Turnstile)가 응답하지 않아요. 회사·학교 와이파이가 막고 있을 수 있어요. 휴대폰 데이터 같은 다른 네트워크에서 다시 시도해 주세요.";

// From the iOS app's empty-input messages.
const EMPTY_MESSAGES = [
  "디코드할 텍스트를 입력하세요.",
  "뭐라도 입력해 주세요 🙏",
  "no 텍스트, no 디코드",
  "Zalpha도 실제 텍스트가 필요합니다.",
  "빈칸으로는 어렵습니다...",
  "이건 sub3 행동입니다.",
];
const TOO_LONG = `1~${MAX_INPUT_CHARS}자 사이로 입력해 주세요.`;
// "???" and the like: caught here so it costs no request and no Turnstile token.
const PUNCTUATION_ONLY = "문장부호만으로는 디코드할 수 없어요. 단어나 이모지를 넣어 주세요.";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const form = $<HTMLFormElement>("decode-form");
const input = $<HTMLTextAreaElement>("input");
const counter = $("counter");
const submit = $<HTMLButtonElement>("submit");
const submitLabel = $("submit-label");
const swap = $<HTMLButtonElement>("swap");
const autoChip = $<HTMLButtonElement>("auto-chip");
const srcLang = $("src-lang");
const dstLang = $("dst-lang");
const message = $("form-message");
const results = $("results");
const resultSource = $("result-source");
const resultSourceText = $("result-source-text");
const resultSourceDir = $("result-source-dir");
const resultsStatus = $("results-status");
const caution = $("caution");
const cautionText = $("caution-text");
const memeNote = $("meme-note");
const terms = $("terms");
const termsTitle = $("terms-title");
const termsList = $("terms-list");
const popular = $("popular");
const popularTitle = $("popular-title");
const popularNote = $("popular-note");
const popularLists = $("popular-lists");
const popularMore = $<HTMLButtonElement>("popular-more");
const themeToggle = $<HTMLButtonElement>("theme-toggle");
const turnstileBox = $("turnstile");

let manualDirection: Direction | null = null;
// A popular item fixes the direction only for that item; typing new text goes back to auto.
let directionFromPopular = false;
let busy = false;
let lastResult: DecodeResult | null = null;
// The sentence the results on screen are for, put back if a newer decode fails.
let lastSource: { text: string; direction: Direction } | null = null;

/* ---------- Direction ---------- */

function currentDirection(): Direction {
  return manualDirection ?? detectDirection(input.value);
}

function renderDirection() {
  const d = currentDirection();
  srcLang.textContent = d === "en-ko" ? "영어" : "한국어";
  dstLang.textContent = d === "en-ko" ? "한국어" : "영어";
  autoChip.setAttribute("aria-pressed", String(manualDirection === null));
}

swap.addEventListener("click", () => {
  manualDirection = currentDirection() === "en-ko" ? "ko-en" : "en-ko";
  directionFromPopular = false;
  renderDirection();
});

autoChip.addEventListener("click", () => {
  manualDirection = null;
  renderDirection();
});

/* ---------- Input ---------- */

function renderCounter() {
  const n = [...input.value].length;
  counter.textContent = `${n}/${MAX_INPUT_CHARS}`;
  counter.classList.toggle("is-near", n > MAX_INPUT_CHARS - 20);
}

input.addEventListener("input", () => {
  if (directionFromPopular) {
    manualDirection = null;
    directionFromPopular = false;
  }
  renderCounter();
  renderDirection();
});

input.addEventListener("keydown", (e) => {
  // Korean IME: Enter that commits a syllable must not submit.
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    // requestSubmit is Safari 16+; iOS 15 (iPhone 7 and older) only has click().
    if (typeof form.requestSubmit === "function") form.requestSubmit();
    else submit.click();
  }
});

form.addEventListener("submit", (e) => {
  e.preventDefault();
  void decode(input.value);
});

/* ---------- Turnstile (loaded on first interaction, keeps the first paint free of third parties) ---------- */

interface TurnstileApi {
  render(el: HTMLElement, options: Record<string, unknown>): string;
  reset(id: string): void;
}
declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

// A decode waits at most this long for the script, counted from when it started loading (the
// first focus on the input), so the next decode doesn't wait again. Then it goes without a token:
// cache hits still show, new sentences get turnstile_failed (shown as TURNSTILE_SLOW). The script
// tag stays, so a late load still renders the widget and the decode after that gets a token.
const TURNSTILE_LOAD_MS = 10_000;

let turnstileReady: Promise<void> | null = null;
let turnstileLoadStarted = 0;
// The last attempt to load the Turnstile script failed (blocked or offline); the next one retries.
let turnstileBlocked = false;
let widgetId: string | undefined;
let pendingToken: string | null = null;
const tokenWaiters: ((token: string | null) => void)[] = [];
// Managed mode is showing its checkbox and won't hand out a token until someone clicks it.
let awaitingInteraction = false;

function deliverToken(token: string | null) {
  awaitingInteraction = false;
  const waiter = tokenWaiters.shift();
  if (waiter) waiter(token);
  else pendingToken = token;
}

function loadTurnstile(): Promise<void> {
  turnstileReady ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.onload = () => {
      turnstileBlocked = false;
      resolve();
    };
    script.onerror = () => {
      turnstileBlocked = true;
      script.remove();
      reject(new Error("turnstile failed to load"));
    };
    turnstileLoadStarted = Date.now();
    // The message for a stalled load follows this load, not an earlier one that failed.
    turnstileBlocked = false;
    document.head.append(script);
  })
    .then(() => {
      widgetId = window.turnstile!.render(turnstileBox, {
        sitekey: turnstileBox.dataset.sitekey,
        action: "decode",
        appearance: "interaction-only",
        language: "ko",
        "refresh-expired": "auto",
        callback: (token: string) => deliverToken(token),
        "expired-callback": () => {
          awaitingInteraction = false;
          pendingToken = null;
        },
        "error-callback": () => deliverToken(null),
        // Managed mode sometimes wants a click; without a hint the page just looks stuck.
        "before-interactive-callback": () => {
          awaitingInteraction = true;
          // Only while a decode waits for the token; otherwise decode() shows it on the next
          // submit, and an error message on screen stays readable.
          if (busy) showMessage(TURNSTILE_HINT);
        },
        "after-interactive-callback": () => {
          awaitingInteraction = false;
          hideTurnstileHint();
        },
      });
    })
    .catch(() => {
      turnstileReady = null;
    });
  return turnstileReady;
}

/** A fresh single-use token, or null if Turnstile is unavailable (cache hits still work without one). */
async function takeToken(): Promise<string | null> {
  const ready = loadTurnstile();
  const loadLeft = msLeft(turnstileLoadStarted, TURNSTILE_LOAD_MS, Date.now());
  if ((await raceTimeout(ready, loadLeft)) === TIMED_OUT) return null;
  if (!window.turnstile || widgetId === undefined) return null;
  if (pendingToken) {
    const token = pendingToken;
    pendingToken = null;
    return token;
  }
  return new Promise((resolve) => {
    tokenWaiters.push(resolve);
    setTimeout(() => {
      const i = tokenWaiters.indexOf(resolve);
      if (i >= 0) {
        tokenWaiters.splice(i, 1);
        resolve(null);
      }
    }, 30_000);
  });
}

/** Tokens are single-use: start solving the next one in the background. */
function refreshToken() {
  if (window.turnstile && widgetId !== undefined) window.turnstile.reset(widgetId);
}

input.addEventListener("focus", () => void loadTurnstile(), { once: true });

/* ---------- Decode ---------- */

function showMessage(text: string) {
  message.textContent = text;
  message.hidden = false;
}

function hideTurnstileHint() {
  if (message.textContent === TURNSTILE_HINT) message.hidden = true;
}

/** Smooth scrolling unless the reader asked for reduced motion. */
function scrollBehavior(): ScrollBehavior {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}

// The page gives up on /api/decode after 90 s. The server's slowest answer is about 70 s, with
// Anthropic first and Workers AI as the backup: two Claude calls that each time out at 25 s
// (providers/anthropic.ts), two Workers AI calls (about 9.5 s at most so far, no limit of their
// own), D1, and the Turnstile check (5 s limit in worker/turnstile.ts). With Workers AI alone
// (2026-12-22) the two Claude calls drop out; the two Workers AI calls, D1 and the Turnstile check
// remain. Recompute this if any of those change.
const DECODE_TIMEOUT_MS = 90_000;

/**
 * POST /api/decode, with one time limit over the request and reading its body. Throws "timeout"
 * or "network"; any status comes back with its body (null when it isn't JSON).
 */
async function postDecode(payload: { text: string; direction: Direction; turnstileToken?: string }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DECODE_TIMEOUT_MS);
  try {
    const res = await fetch("/api/decode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    // Read the text first: a failed read is the network (or the timeout), a failed parse is a body
    // that isn't JSON (a Cloudflare error page, a wifi login page) and the status picks the message.
    // res.json() can't tell them apart on Safari, which rejects a bad body with a DOMException.
    const raw = await res.text();
    let body: unknown = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
    return { res, body };
  } catch {
    throw new Error(controller.signal.aborted ? "timeout" : "network");
  } finally {
    clearTimeout(timer);
    refreshToken();
  }
}

/** The message for a failed decode. */
function failureMessage(code: string): string {
  // Cache hits work without a token, so a script that never loaded only shows up as turnstile_failed.
  if (code === "turnstile_failed" && !window.turnstile) return turnstileBlocked ? TURNSTILE_BLOCKED : TURNSTILE_SLOW;
  return errorMessage(code);
}

// "verifying" = waiting for a Turnstile token, "decoding" = the request is in flight.
const SUBMIT_LABELS = { idle: "디코드", verifying: "확인 중…", decoding: "디코드 중…" };

function setBusy(state: keyof typeof SUBMIT_LABELS) {
  busy = state !== "idle";
  submit.disabled = busy;
  submit.setAttribute("aria-busy", String(busy));
  submitLabel.textContent = SUBMIT_LABELS[state];
  results.setAttribute("aria-busy", String(busy));
  renderPopularDisabled();
}

async function decode(raw: string) {
  if (busy) return;
  const text = raw.trim().replace(/\s+/g, " ");
  if (!text) {
    showMessage(EMPTY_MESSAGES[Math.floor(Math.random() * EMPTY_MESSAGES.length)]!);
    input.focus();
    return;
  }
  if ([...text].length > MAX_INPUT_CHARS) {
    showMessage(TOO_LONG);
    return;
  }
  if (isPunctuationOnly(text)) {
    showMessage(PUNCTUATION_ONLY);
    input.focus();
    return;
  }
  // Clear the last message, except the "tick the box" hint while the checkbox is still waiting.
  if (awaitingInteraction) showMessage(TURNSTILE_HINT);
  else message.hidden = true;

  setBusy("verifying");
  results.hidden = false;
  const direction = currentDirection();
  // Filled now so the line holds its place under the skeleton (it stays invisible while busy)
  // and the cards don't jump down when the results land.
  showSource(text, direction);
  try {
    const token = await takeToken();
    // Got a token, or gave up waiting; either way the "tick the box" hint is done.
    hideTurnstileHint();
    setBusy("decoding");
    const { res, body } = await postDecode({ text, direction, turnstileToken: token ?? undefined });
    const data = body as DecodeResult | null;
    if (!res.ok || !data?.renderings) throw new Error(failureCode(res.status, body));
    renderResult(data, text);
  } catch (err) {
    showMessage(failureMessage(err instanceof Error ? err.message : "unknown"));
    // A previous result stays on screen as it was (setBusy clears the skeleton); scrolling to it
    // could push the message off-screen on a phone, so bring the message into view instead.
    if (!lastResult) results.hidden = true;
    else if (lastSource) showSource(lastSource.text, lastSource.direction);
    message.scrollIntoView({ behavior: scrollBehavior(), block: "nearest" });
  } finally {
    setBusy("idle");
  }
}

const RESULTS_READY = "디코드 결과가 나왔어요. 격식, 캐주얼, 밈 세 가지 표현이 아래에 있어요.";

/** Screen readers read out the status line; clearing it first makes the same text announce again. */
function announce(text: string) {
  resultsStatus.textContent = "";
  setTimeout(() => {
    resultsStatus.textContent = text;
  }, 100);
}

/** The line above the results naming the sentence they are for (the input may have changed since). */
function showSource(text: string, direction: Direction) {
  resultSourceText.textContent = text;
  resultSourceText.lang = direction === "en-ko" ? "en" : "ko";
  resultSourceDir.textContent = direction === "en-ko" ? "영어 → 한국어" : "한국어 → 영어";
  resultSource.hidden = false;
}

function renderResult(data: DecodeResult, text: string) {
  lastResult = data;
  const labels = LABELS[data.direction === "en-ko" ? "ko" : "en"];
  results.lang = data.direction === "en-ko" ? "ko" : "en";

  lastSource = { text, direction: data.direction };
  showSource(text, data.direction);
  announce(RESULTS_READY);

  for (const style of STYLES) {
    const r = data.renderings[style];
    results.querySelector(`[data-label="${style}"]`)!.textContent = labels[style];
    results.querySelector(`[data-text="${style}"]`)!.textContent = r.text;
    results.querySelector(`[data-why="${style}"]`)!.textContent = r.why;
    const copy = results.querySelector<HTMLButtonElement>(`[data-copy="${style}"]`)!;
    copy.setAttribute("aria-label", labels.copy(labels[style]));
    copy.classList.remove("is-copied");
  }

  memeNote.textContent = labels.approx;
  memeNote.hidden = data.renderings.meme.exact_match;

  cautionText.textContent = data.caution;
  caution.hidden = !data.caution;

  termsTitle.textContent = labels.terms;
  termsList.replaceChildren(
    ...data.terms.flatMap((t) => {
      const dt = document.createElement("dt");
      dt.textContent = t.term;
      const dd = document.createElement("dd");
      dd.textContent = t.meaning;
      const nodes: HTMLElement[] = [dt, dd];
      if (t.origin) {
        const origin = document.createElement("dd");
        origin.className = "origin";
        origin.textContent = `${labels.origin}: ${t.origin}`;
        nodes.push(origin);
      }
      return nodes;
    }),
  );
  terms.hidden = data.terms.length === 0;

  const top = results.getBoundingClientRect().top;
  if (top > window.innerHeight * 0.6 || top < 0) {
    results.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
  }
}

// Each copy button's timer for taking "복사됨" (or "Copied") and the check mark off again.
const copiedTimers = new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>();

results.addEventListener("click", async (e) => {
  const button = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-copy]");
  if (!button || !lastResult) return;
  const style = button.dataset.copy as Style;
  try {
    await navigator.clipboard.writeText(lastResult.renderings[style].text);
  } catch {
    return;
  }
  const labels = LABELS[lastResult.direction === "en-ko" ? "ko" : "en"];
  button.classList.add("is-copied");
  button.setAttribute("aria-label", labels.copied);
  // Another copy on the same button starts the 1.5 s over.
  clearTimeout(copiedTimers.get(button));
  copiedTimers.set(
    button,
    setTimeout(() => {
      button.classList.remove("is-copied");
      // The label for the result on screen by then, as renderResult sets it: a newer result, maybe
      // in the other language, may have arrived since the copy.
      const current = LABELS[lastResult!.direction === "en-ko" ? "ko" : "en"];
      button.setAttribute("aria-label", current.copy(current[style]));
    }, 1500),
  );
});

/* ---------- Popular ---------- */

// While a decode runs, items stay focusable but do nothing (aria-disabled rather than disabled,
// so focus isn't dropped from the item that was just clicked).
function renderPopularDisabled() {
  for (const button of popularLists.querySelectorAll<HTMLButtonElement>(".pop-item")) {
    if (busy) button.setAttribute("aria-disabled", "true");
    else button.removeAttribute("aria-disabled");
  }
}

async function loadPopular() {
  let data: Partial<PopularPayload>;
  // Without the list, the wide-screen layout drops its column instead of leaving it empty.
  const noPopular = () => popular.parentElement?.classList.add("no-popular");
  try {
    const res = await fetch("/api/popular");
    if (!res.ok) return noPopular();
    data = await res.json();
  } catch {
    return noPopular();
  }
  const all = data.lists ?? [];
  const lists = all.filter((list) => list.items?.length);
  // "2026년 10월 인기 단어" when both lists are from the same month; early in a month one language
  // can still show last month's list, so then each list names its own month. With nothing to list
  // yet, the panel still shows (its column would otherwise sit empty on wide screens) with a short
  // line instead, titled with the month the server is counting.
  const months = new Set((lists.length ? lists : all).map((list) => list.month));
  const shared = months.size === 1 ? [...months][0]! : null;
  popularTitle.textContent = shared ? `${monthLabel(shared)} 인기 단어` : "인기 단어";
  popularNote.textContent = lists.length ? POPULAR_NOTE : POPULAR_EMPTY;
  popularLists.replaceChildren(
    ...lists.map((list) => {
      const group = document.createElement("section");
      group.className = "pop-group";
      const heading = document.createElement("h3");
      heading.textContent = shared
        ? POPULAR_LIST_NAME[list.direction]
        : `${POPULAR_LIST_NAME[list.direction]} · ${monthLabel(list.month)}`;
      const ol = document.createElement("ol");
      ol.append(
        ...list.items.map((item, i) => {
          const li = popularItem(item, list.direction);
          li.classList.toggle("pop-extra", i >= POPULAR_PREVIEW);
          return li;
        }),
      );
      group.append(heading, ol);
      return group;
    }),
  );
  popularMore.hidden = !lists.some((list) => list.items.length > POPULAR_PREVIEW);
  renderPopularDisabled();
  popular.hidden = false;
}

popularMore.addEventListener("click", () => {
  const open = popular.classList.toggle("is-open");
  popularMore.setAttribute("aria-expanded", String(open));
  popularMore.textContent = open ? POPULAR_MORE.open : POPULAR_MORE.closed;
});

function monthLabel(month: string): string {
  const [year, m] = month.split("-");
  return `${year}년 ${Number(m)}월`;
}

function popularItem(item: { text: string; count: number }, direction: Direction): HTMLLIElement {
  const li = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "pop-item";
  const text = document.createElement("span");
  text.className = "pop-text";
  text.lang = direction === "en-ko" ? "en" : "ko";
  text.textContent = item.text;
  const count = document.createElement("span");
  count.className = "pop-count";
  count.textContent = `${item.count.toLocaleString("ko-KR")}회`;
  button.append(text, count);
  button.addEventListener("click", () => {
    // Swapping the input mid-decode would leave it showing text that was never sent.
    if (busy) return;
    input.value = item.text;
    manualDirection = direction;
    directionFromPopular = true;
    renderCounter();
    renderDirection();
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
    void decode(item.text);
  });
  li.append(button);
  return li;
}

/* ---------- Theme ---------- */

function effectiveTheme(): "light" | "dark" {
  const set = document.documentElement.dataset.theme;
  if (set === "light" || set === "dark") return set;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function renderThemeButton() {
  themeToggle.setAttribute("aria-label", effectiveTheme() === "dark" ? "라이트 모드로 전환" : "다크 모드로 전환");
}

themeToggle.addEventListener("click", () => {
  const next = effectiveTheme() === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem("theme", next);
  } catch {
    // Private mode or blocked storage: the choice just won't persist.
  }
  renderThemeButton();
});

window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", renderThemeButton);

/* ---------- Start ---------- */

renderCounter();
renderDirection();
renderThemeButton();
void loadPopular();
