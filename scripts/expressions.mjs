#!/usr/bin/env node
// Owner commands for popular-list expressions: take one off the list, put it back, list what is
// blocked, or show the all-time ranking. Runs against the deployed D1 and KV through wrangler
// (logged in with `npx wrangler login`).
//
//   npm run block -- "표현"            # move its counts to blocked_expressions; never counted again
//   npm run unblock -- "표현"          # put the counts back; it can rejoin the list at the next hourly rebuild
//   npm run blocked                    # what is blocked now
//   npm run top                        # all-time top 20 per language
//   npm run blocked -- --local         # the local `npm run dev` database instead (after the `--`:
//                                      # npm keeps a --local before it for itself)
//
// The SQL lives in scripts/expressions-sql.ts (tested in worker/test/block.test.ts).

import { spawnSync } from "node:child_process";
import {
  LIST_BLOCKED,
  MAX_TERM_CHARS,
  blockStatements,
  blockTarget,
  expressionKeyFor,
  groupBlocked,
  lookupStatements,
  topStatement,
  unblockStatements,
} from "./expressions-sql.ts";

const DB = "zalpha-decoder";
const POPULAR_KEY = "popular.json";
const DIRECTION_NAME = { "en-ko": "영어 표현", "ko-en": "한국어 표현" };
const USAGE =
  '사용법: npm run block -- "표현" | npm run unblock -- "표현" | npm run blocked | npm run top  (로컬 DB는 끝에 -- --local)';
const TOP_N = 20;

const [command, ...rest] = process.argv.slice(2);
const flags = rest.filter((a) => a.startsWith("--"));
const unknown = flags.filter((f) => f !== "--local" && f !== "--remote");
if (unknown.length || (flags.includes("--local") && flags.includes("--remote"))) {
  console.error(`모르는 옵션이에요: ${flags.join(" ")}\n${USAGE}`);
  process.exit(1);
}
const where = flags.includes("--local") ? "--local" : "--remote";
const term = rest.filter((a) => !a.startsWith("--")).join(" ");
const place = where === "--local" ? "로컬 DB" : "배포된 DB";

function wrangler(args) {
  const run = spawnSync("npx", ["wrangler", ...args], { encoding: "utf8" });
  if (run.status !== 0) {
    throw new Error(`wrangler ${args.slice(0, 3).join(" ")} failed:\n${(run.stdout + run.stderr).trim().slice(-1500)}`);
  }
  return run.stdout;
}

/** Runs the statements in one request and returns each statement's rows. */
function sql(statements) {
  const out = JSON.parse(wrangler(["d1", "execute", DB, where, "--json", "--command", statements.join(";\n")]));
  if (!Array.isArray(out)) throw new Error(`unexpected wrangler output: ${JSON.stringify(out).slice(0, 500)}`);
  return out.map((r) => r.results ?? []);
}

/**
 * Drops the blocked keys from the cached popular list now, instead of at the next hourly rebuild.
 * `dropped` is how many items it dropped, or null when the cache couldn't be read or written (the
 * D1 block already holds, and the next rebuild leaves the expression out anyway). `legacy` means
 * the cached list is from a Worker that predates blocking.
 */
async function dropFromPopular(target) {
  let raw;
  try {
    raw = wrangler(["kv", "key", "get", POPULAR_KEY, "--binding", "CACHE", where, "--text"]);
  } catch (err) {
    // No list built yet: --remote fails with a 404, --local prints "Value not found".
    if (/\b404\b|not found/i.test(String(err))) return { dropped: 0, legacy: false };
    console.error(String(err).split("\n").slice(0, 3).join("\n"));
    return { dropped: null, legacy: false };
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return { dropped: 0, legacy: false }; // "Value not found" (--local) or no list yet
  }
  const legacy = !Array.isArray(payload.lists);
  const blocked = new Set(Object.values(target.keys));
  let dropped = 0;
  const keep = async (items, direction) => {
    const kept = [];
    for (const item of items ?? []) {
      if (blocked.has(await expressionKeyFor(item.direction ?? direction, item.text))) dropped++;
      else kept.push(item);
    }
    return kept;
  };
  let next;
  if (!legacy) {
    const lists = [];
    for (const list of payload.lists) lists.push({ ...list, items: await keep(list.items, list.direction) });
    next = { ...payload, lists };
  } else {
    // A Worker from before the monthly lists ({ items: [{ text, direction, count }] }), e.g. this
    // script running ahead of a deploy, or after a rollback.
    next = { ...payload, items: await keep(payload.items) };
  }
  if (!dropped) return { dropped: 0, legacy };
  try {
    wrangler(["kv", "key", "put", POPULAR_KEY, JSON.stringify(next), "--binding", "CACHE", where]);
  } catch (err) {
    console.error(String(err).split("\n").slice(0, 3).join("\n"));
    return { dropped: null, legacy };
  }
  return { dropped, legacy };
}

function popularLine(dropped) {
  if (dropped === null) return "인기 목록 캐시는 고치지 못했어요. 다음 정각 갱신 때 빠져요.";
  return dropped ? "지금 인기 목록에서도 뺐어요. 사이트에는 몇 분 안에 반영돼요." : "지금 인기 목록에는 없었어요.";
}

/** A copy-pasteable command: the term in single quotes, so zsh doesn't expand ! or $. */
function hint(cmd, t) {
  return `npm run ${cmd} -- '${t.term.replaceAll("'", "'\\''")}'${where === "--local" ? " --local" : ""}`;
}

function kstDate(seconds) {
  return kstTime(seconds).slice(0, 10);
}

function kstTime(seconds) {
  return new Date((seconds + 9 * 3600) * 1000).toISOString().slice(0, 16).replace("T", " ");
}

async function target() {
  const t = await blockTarget(term);
  if (!t) {
    console.error(`표현을 1~${MAX_TERM_CHARS}자로 적어 주세요. 예: npm run ${command} -- "no cap"`);
    process.exit(1);
  }
  return t;
}

const now = Math.floor(Date.now() / 1000);

if (command === "block") {
  const t = await target();
  const [counted, blocked] = sql(lookupStatements(t));
  const already = !counted.length && blocked.length === Object.keys(t.keys).length;
  if (!already) sql(blockStatements(t, now));
  // Also on a re-run, so it repairs the cached list if the last run couldn't.
  const { dropped, legacy } = await dropFromPopular(t);
  if (already) {
    console.log(`'${t.term}'은(는) 이미 내려져 있어요.`);
  } else if (counted.length) {
    for (const row of counted) {
      console.log(`'${row.display}'(${DIRECTION_NAME[row.direction]}, 누적 ${row.total}회)을(를) 내렸어요.`);
    }
    console.log("집계는 blocked_expressions로 옮겼고, 이 표현은 영어·한국어 어느 쪽으로 들어와도 세지 않아요.");
  } else {
    console.log(`'${t.term}'은(는) 아직 집계된 적이 없어서 미리 막아 뒀어요. 영어·한국어 어느 쪽으로 들어와도 세지 않아요.`);
  }
  console.log(`${popularLine(dropped)} (${place})`);
  if (legacy) {
    // That Worker neither skips blocked expressions when counting nor leaves them out of its list.
    console.log(
      "⚠️ 지금 돌고 있는 사이트는 내리기를 모르는 이전 버전이에요. 새 버전이 배포되기 전까지는 이 표현을 다시 세고, 다음 정각에 목록에 다시 올릴 수 있어요. 배포가 끝나면 같은 명령을 한 번 더 실행해 주세요.",
    );
  }
  if (!already) console.log(`되돌리기: ${hint("unblock", t)}`);
} else if (command === "unblock") {
  const t = await target();
  const [, blocked] = sql(lookupStatements(t));
  if (!blocked.length) {
    console.log(`'${t.term}'은(는) 내려진 표현이 아니에요. (${place})`);
    process.exit(0);
  }
  sql(unblockStatements(t));
  const restored = blocked.filter((row) => row.total > 0);
  for (const row of restored) {
    console.log(`'${row.display}'(${DIRECTION_NAME[row.direction]}, 누적 ${row.total}회)을(를) 되돌렸어요.`);
  }
  if (restored.length) {
    console.log(`다음 정각 인기 목록 갱신 때 조건을 채우면 다시 보여요. (${place})`);
  } else {
    console.log(`'${t.term}'을(를) 미리 막아 둔 것을 풀었어요. (${place})`);
  }
} else if (command === "list") {
  const [rows] = sql([LIST_BLOCKED]);
  const entries = groupBlocked(rows);
  if (!entries.length) {
    console.log(`내려진 표현이 없어요. (${place})`);
  } else {
    console.log(`내려진 표현 ${entries.length}개 (${place}, 시각은 한국 시간)`);
    for (const e of entries) {
      const totals = Object.entries(e.totals).map(([d, n]) => `${DIRECTION_NAME[d]} ${n}회`);
      console.log(`- ${e.display}  ${totals.length ? `누적 ${totals.join(", ")}` : "미리 막음"}  ${kstTime(e.blocked_at)}`);
    }
  }
} else if (command === "top") {
  const [rows] = sql([topStatement(TOP_N)]);
  console.log(`누적 많이 찾은 표현 (${place}, 한 사람은 하루 1번으로 셈, 내린 표현 제외)`);
  for (const direction of ["en-ko", "ko-en"]) {
    const list = rows.filter((r) => r.direction === direction);
    console.log(`\n${DIRECTION_NAME[direction]}${list.length ? "" : ": 아직 없어요"}`);
    list.forEach((r, i) => {
      const hidden = r.listable ? "" : "  (연락처처럼 보여 목록 제외)";
      console.log(`${String(i + 1).padStart(2)}. ${r.display}  누적 ${r.total}회  마지막 ${kstDate(r.last_seen)}${hidden}`);
    });
  }
} else {
  console.error(USAGE);
  process.exit(1);
}
