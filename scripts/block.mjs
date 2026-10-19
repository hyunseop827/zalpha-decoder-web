#!/usr/bin/env node
// Takes an expression off the popular list, puts it back, or lists what is blocked. Runs against
// the deployed D1 and KV through wrangler (logged in with `npx wrangler login`).
//
//   npm run block -- "표현"       # move its counts to blocked_expressions; never counted again
//   npm run unblock -- "표현"     # put the counts back; it can rejoin the list at the next hourly rebuild
//   npm run blocked               # what is blocked now
//   ... -- --local                # the local `npm run dev` database instead
//
// The SQL lives in scripts/block-sql.ts (tested in worker/test/block.test.ts).

import { spawnSync } from "node:child_process";
import {
  LIST_BLOCKED,
  MAX_TERM_CHARS,
  blockStatements,
  blockTarget,
  expressionKeyFor,
  lookupStatements,
  unblockStatements,
} from "./block-sql.ts";

const DB = "zalpha-decoder";
const POPULAR_KEY = "popular.json";
const DIRECTION_NAME = { "en-ko": "영어 표현", "ko-en": "한국어 표현" };

const argv = process.argv.slice(2);
const where = argv.includes("--local") ? "--local" : "--remote";
const [command, ...rest] = argv.filter((a) => a !== "--local");
const term = rest.join(" ");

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

/** Drops the blocked keys from the cached popular list now, instead of at the next hourly rebuild. */
async function dropFromPopular(target) {
  let raw;
  try {
    raw = wrangler(["kv", "key", "get", POPULAR_KEY, "--binding", "CACHE", where, "--text"]);
  } catch {
    return 0; // no list built yet
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return 0;
  }
  const blocked = new Set(Object.values(target.keys));
  const keep = [];
  for (const item of payload.items ?? []) {
    if (!blocked.has(await expressionKeyFor(item.direction, item.text))) keep.push(item);
  }
  const dropped = (payload.items ?? []).length - keep.length;
  if (dropped) {
    wrangler(["kv", "key", "put", POPULAR_KEY, JSON.stringify({ ...payload, items: keep }), "--binding", "CACHE", where]);
  }
  return dropped;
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
const place = where === "--local" ? "로컬 DB" : "배포된 DB";

if (command === "block") {
  const t = await target();
  const [counted, blocked] = sql(lookupStatements(t));
  if (!counted.length && blocked.length) {
    console.log(`'${t.term}'은(는) 이미 내려져 있어요. (${place})`);
    process.exit(0);
  }
  sql(blockStatements(t, now));
  const dropped = await dropFromPopular(t);
  if (counted.length) {
    for (const row of counted) {
      console.log(`'${row.display}'(${DIRECTION_NAME[row.direction]}, 누적 ${row.total}회)을(를) 내렸어요.`);
    }
    console.log("집계는 blocked_expressions로 옮겼고, 이 표현은 앞으로 세지 않아요.");
  } else {
    console.log(`'${t.term}'은(는) 아직 집계된 적이 없어서, ${DIRECTION_NAME[t.direction]}으로 미리 막아 뒀어요.`);
  }
  console.log(
    dropped
      ? `지금 인기 목록에서도 뺐어요. 사이트에는 몇 분 안에 반영돼요. (${place})`
      : `지금 인기 목록에는 없었어요. (${place})`,
  );
  console.log(`되돌리기: npm run unblock -- "${t.term}"`);
} else if (command === "unblock") {
  const t = await target();
  const [, blocked] = sql(lookupStatements(t));
  if (!blocked.length) {
    console.log(`'${t.term}'은(는) 내려진 표현이 아니에요. (${place})`);
    process.exit(0);
  }
  sql(unblockStatements(t, now));
  for (const row of blocked) {
    console.log(
      row.total > 0
        ? `'${row.display}'(${DIRECTION_NAME[row.direction]}, 누적 ${row.total}회)을(를) 되돌렸어요.`
        : `'${row.display}'의 미리 막아 둔 것을 풀었어요.`,
    );
  }
  if (blocked.some((row) => row.total > 0)) {
    console.log(`다음 정각 인기 목록 갱신 때 조건을 채우면 다시 보여요. (${place})`);
  }
} else if (command === "list") {
  const [rows] = sql([LIST_BLOCKED]);
  if (!rows.length) {
    console.log(`내려진 표현이 없어요. (${place})`);
  } else {
    console.log(`내려진 표현 ${rows.length}개 (${place}, 시각은 한국 시간)`);
    for (const row of rows) {
      console.log(`- ${row.display}  ${DIRECTION_NAME[row.direction]}  누적 ${row.total}회  ${kstTime(row.blocked_at)}`);
    }
  }
} else {
  console.error('사용법: npm run block -- "표현" | npm run unblock -- "표현" | npm run blocked');
  process.exit(1);
}
