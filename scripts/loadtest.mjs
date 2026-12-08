#!/usr/bin/env node
/**
 * Subject Zero — 20-Team x 4-Player (80 VU) Squad Co-op Load, Race & Consistency Test
 *
 * Tests realistic campus-NAT traffic (all 80 players behind one shared IP) against a
 * running production server (`npm run start`) backed by live Supabase Postgres.
 *
 * Phases:
 *   1. Admin login + snapshot game_state + provision 20 squads (80 players)
 *   2. 80 concurrent joins + 80-VU simultaneous /api/lobby start race
 *   3. Round 1 turn-guard + duplicate /api/answer lock race + R1 completion (20 teams)
 *   4. 63s sustained 80-VU /api/state polling + 80-VU thundering-herd burst + /api/leaderboard
 *   5. Advance test squads to Round 5 + 80-VU simultaneous /api/round5/authorize
 *      + 80-VU simultaneous Round 5 (5.1..5.4) completion race
 *   6. Supabase Postgres consistency & invariant audit
 *   7. Full cleanup of all test teams + restore original game_state snapshot
 */

import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createClient } from "@supabase/supabase-js";

function loadEnvLocal() {
  const envPath = path.resolve(process.cwd(), ".env.local");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

loadEnvLocal();

const BASE_URL = process.env.LOADTEST_URL || "http://127.0.0.1:3000";
const NUM_TEAMS = Number(process.env.LOADTEST_TEAMS || 20);
const PLAYERS_PER_TEAM = 4;
const SUSTAINED_MS = Number(process.env.LOADTEST_POLL_MS || 63000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin123";
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment/.env.local");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const ANSWERS = {
  "1.1": "SZ",
  "1.2": "314",
  "1.3": "13",
  "1.4": "SZ-314-13",
  "5.1": "THEY LIED",
  "5.2": "B",
  "5.3": "SHUTDOWN -> AUTHENTICATION -> DATA TRANSFER; B",
  "5.4": "THEY LIED; C",
};

const metrics = new Map();

function recordMetric(bucket, ms, status, ok = status >= 200 && status < 400, errMsg = null) {
  let entry = metrics.get(bucket);
  if (!entry) {
    entry = {
      count: 0,
      ok: 0,
      fail: 0,
      statuses: {},
      latencies: [],
      errors: [],
    };
    metrics.set(bucket, entry);
  }
  entry.count += 1;
  if (ok) entry.ok += 1;
  else entry.fail += 1;
  const key = String(status);
  entry.statuses[key] = (entry.statuses[key] || 0) + 1;
  entry.latencies.push(ms);
  if (errMsg && entry.errors.length < 10) {
    entry.errors.push(errMsg);
  }
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function printMetricsTable() {
  console.log("\n========================================================================================");
  console.log("  ENDPOINT PERFORMANCE SUMMARY (80 VUs / 20 Squads, Campus Shared-IP NAT)");
  console.log("========================================================================================");
  const header =
    "Endpoint".padEnd(22) +
    "Reqs".padStart(7) +
    "OK".padStart(7) +
    "Fail".padStart(7) +
    "Avg".padStart(8) +
    "p50".padStart(8) +
    "p95".padStart(8) +
    "p99".padStart(8) +
    "Max".padStart(8) +
    "  Statuses";
  console.log(header);
  console.log("-".repeat(96));

  for (const [name, entry] of metrics.entries()) {
    const sorted = [...entry.latencies].sort((a, b) => a - b);
    const avg = sorted.length
      ? sorted.reduce((acc, v) => acc + v, 0) / sorted.length
      : 0;
    const p50 = percentile(sorted, 50);
    const p95 = percentile(sorted, 95);
    const p99 = percentile(sorted, 99);
    const max = sorted.length ? sorted[sorted.length - 1] : 0;
    const statuses = Object.entries(entry.statuses)
      .map(([k, v]) => `${k}:${v}`)
      .join(" ");

    console.log(
      name.padEnd(22) +
        String(entry.count).padStart(7) +
        String(entry.ok).padStart(7) +
        String(entry.fail).padStart(7) +
        `${avg.toFixed(0)}ms`.padStart(8) +
        `${p50.toFixed(0)}ms`.padStart(8) +
        `${p95.toFixed(0)}ms`.padStart(8) +
        `${p99.toFixed(0)}ms`.padStart(8) +
        `${max.toFixed(0)}ms`.padStart(8) +
        `  ${statuses}`
    );
    if (entry.errors.length > 0) {
      console.log(`   Sample errors: ${entry.errors.slice(0, 3).join(" | ")}`);
    }
  }
  console.log("========================================================================================\n");
}

function extractCookies(res) {
  const cookies = {};
  const rawList =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : res.headers.get("set-cookie")
        ? [res.headers.get("set-cookie")]
        : [];
  for (const raw of rawList) {
    if (!raw) continue;
    const first = raw.split(";")[0];
    const eq = first.indexOf("=");
    if (eq > 0) {
      cookies[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
    }
  }
  return cookies;
}

function formatCookieHeader(cookieMap) {
  return Object.entries(cookieMap)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function apiCall(bucket, pathname, { method = "GET", body, cookieMap, expectedOk = null } = {}) {
  const t0 = performance.now();
  try {
    const headers = {};
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (cookieMap && Object.keys(cookieMap).length > 0) {
      headers["Cookie"] = formatCookieHeader(cookieMap);
    }
    const res = await fetch(`${BASE_URL}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: "manual",
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (cookieMap) {
      Object.assign(cookieMap, extractCookies(res));
    }
    const ms = performance.now() - t0;
    const ok = expectedOk ? expectedOk(res.status, json) : res.status >= 200 && res.status < 300;
    recordMetric(
      bucket,
      ms,
      res.status,
      ok,
      ok ? null : `${res.status}: ${json?.error || text.slice(0, 120)}`
    );
    return { status: res.status, json, text, ms };
  } catch (err) {
    const ms = performance.now() - t0;
    recordMetric(bucket, ms, "ERR", false, err?.message || String(err));
    return { status: 0, json: null, text: "", ms, error: err };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const runTag = `LT_${Date.now().toString(36).toUpperCase()}`;
  const adminCookies = {};
  let gameStateSnapshot = null;
  const teams = []; // { id, name, joinCode, members: [{ email, name, cookies, memberId, assignedRound, round5QuestionId }] }

  console.log(`\nSubject Zero — 20-Squad x 4-Player (80 VU) Co-op Load Test`);
  console.log(`Target: ${BASE_URL} | Tag: ${runTag} | Sustained poll: ${(SUSTAINED_MS / 1000).toFixed(0)}s\n`);

  // 0. Health pre-check
  const health = await apiCall("health", "/api/health");
  if (health.status !== 200) {
    console.error("Health check failed:", health.status, health.text);
    process.exit(1);
  }
  console.log(`[Phase 0] Health check OK (${health.ms.toFixed(0)}ms)`);

  // Snapshot existing game_state row to restore cleanly after load test
  const { data: gsRow, error: gsErr } = await supabase
    .from("game_state")
    .select("*")
    .eq("id", 1)
    .single();
  if (gsErr) {
    console.error("Failed to snapshot game_state:", gsErr.message);
    process.exit(1);
  }
  gameStateSnapshot = { ...gsRow };
  console.log(`[Phase 0] Snapshot game_state: status=${gsRow.status}`);

  try {
    // Phase 1: Admin login + create 20 squads (80 players)
    const loginRes = await apiCall("admin_login", "/api/admin/login", {
      method: "POST",
      body: { password: ADMIN_PASSWORD },
      cookieMap: adminCookies,
    });
    if (loginRes.status !== 200) {
      throw new Error(`Admin login failed: ${loginRes.status} ${loginRes.text}`);
    }

    if (gsRow.status === "paused") {
      await apiCall("admin_game", "/api/admin/game", {
        method: "POST",
        body: { action: "resume" },
        cookieMap: adminCookies,
      });
    }

    const createPromises = Array.from({ length: NUM_TEAMS }, (_, i) => {
      const idx = String(i + 1).padStart(2, "0");
      const teamName = `LoadTest_${idx}_${runTag}`;
      const members = Array.from({ length: PLAYERS_PER_TEAM }, (__, m) => ({
        name: `Agent_${idx}_${m + 1}`,
        email: `loadtest.${runTag.toLowerCase()}.${idx}.${m + 1}@test.local`,
      }));
      return apiCall("admin_create", "/api/admin/teams/create", {
        method: "POST",
        body: { teamName, members },
        cookieMap: { ...adminCookies },
      }).then((res) => ({ res, teamName, members }));
    });

    const created = await Promise.all(createPromises);
    for (const item of created) {
      if (item.res.status !== 201 || !item.res.json?.team) {
        throw new Error(`Team creation failed (${item.teamName}): ${item.res.status} ${item.res.text}`);
      }
      const t = item.res.json.team;
      teams.push({
        id: t.id,
        name: t.name,
        joinCode: t.joinCode,
        members: item.members.map((m) => ({
          ...m,
          cookies: {},
          memberId: null,
          assignedRound: null,
          round5QuestionId: null,
        })),
      });
    }
    console.log(`[Phase 1] Provisioned ${teams.length} squads (${teams.length * 4} players)`);

    // Phase 2: 80 concurrent joins + discover player roles + 80-VU simultaneous /api/lobby race
    const allPlayers = teams.flatMap((t) =>
      t.members.map((m) => ({ team: t, member: m }))
    );

    await Promise.all(
      allPlayers.map(async ({ team, member }) => {
        const j = await apiCall("join", "/api/join", {
          method: "POST",
          body: { joinCode: team.joinCode, email: member.email },
          cookieMap: member.cookies,
        });
        if (j.status !== 200) {
          throw new Error(`Join failed for ${member.email}: ${j.status} ${j.text}`);
        }
        const st = await apiCall("state_init", "/api/state", {
          cookieMap: member.cookies,
        });
        if (st.status !== 200 || !st.json?.currentMember) {
          throw new Error(`Initial state failed for ${member.email}: ${st.status} ${st.text}`);
        }
        member.memberId = st.json.currentMember.id;
        member.assignedRound = st.json.currentMember.assigned_round;
        member.round5QuestionId = st.json.currentMember.round5_question_id;
      })
    );
    console.log(`[Phase 2a] 80 concurrent player joins + initial /api/state verified`);

    // Race Test 1: All 80 players hit POST /api/lobby at the exact same millisecond
    const lobbyResults = await Promise.all(
      allPlayers.map(({ member }) =>
        apiCall("lobby_race", "/api/lobby", {
          method: "POST",
          body: {},
          cookieMap: member.cookies,
          expectedOk: (s) => s === 200 || s === 409,
        })
      )
    );
    const lobby500s = lobbyResults.filter((r) => r.status >= 500 || r.status === 0).length;
    const { data: lobbyTeams } = await supabase
      .from("teams")
      .select("id, lobby_ready, started_at")
      .in("id", teams.map((t) => t.id));
    const lobbyReadyCount = (lobbyTeams || []).filter((t) => t.lobby_ready && t.started_at).length;
    console.log(`[Phase 2b] 80-VU simultaneous /api/lobby race finished (ready=${lobbyReadyCount}/${teams.length}, 5xx/err=${lobby500s})`);
    if (lobbyReadyCount !== teams.length) {
      throw new Error(`Expected all ${teams.length} teams lobby_ready=true, got ${lobbyReadyCount}`);
    }

    // Ensure game_state is running
    const { data: postLobbyGs } = await supabase.from("game_state").select("status").eq("id", 1).single();
    if (postLobbyGs?.status !== "running") {
      await apiCall("admin_game", "/api/admin/game", {
        method: "POST",
        body: { action: "start" },
        cookieMap: adminCookies,
        expectedOk: (s) => s === 200 || s === 409,
      });
    }

    // Phase 3: Round 1 turn-guard + duplicate /api/answer lock race + R1 completion (all 20 teams)
    let r1RaceWonCount = 0;
    let r1RaceRejectedCount = 0;
    let r1GuardBlockedCount = 0;

    await Promise.all(
      teams.map(async (team) => {
        const r1Player = team.members.find((m) => m.assignedRound === 1);
        const r2Player = team.members.find((m) => m.assignedRound === 2);
        if (!r1Player || !r2Player) {
          throw new Error(`Missing R1 or R2 member on ${team.name}`);
        }

        // Wrong-turn check: R2 player tries /api/round/start during Round 1 -> expect 403
        const guardRes = await apiCall("round_start_guard", "/api/round/start", {
          method: "POST",
          body: {},
          cookieMap: r2Player.cookies,
          expectedOk: (s) => s === 403,
        });
        if (guardRes.status === 403) r1GuardBlockedCount += 1;

        // R1 player starts Round 1
        const startRes = await apiCall("round_start", "/api/round/start", {
          method: "POST",
          body: {},
          cookieMap: r1Player.cookies,
        });
        if (startRes.status !== 200) {
          throw new Error(`R1 start failed on ${team.name}: ${startRes.status} ${startRes.text}`);
        }

        // Race Test 2: Duplicate concurrent /api/answer for 1.1 ("SZ")
        const [a1, a2] = await Promise.all([
          apiCall("answer_r1_race", "/api/answer", {
            method: "POST",
            body: { questionId: "1.1", answer: ANSWERS["1.1"] },
            cookieMap: r1Player.cookies,
            expectedOk: (s) => s === 200 || s === 409 || s === 400,
          }),
          apiCall("answer_r1_race", "/api/answer", {
            method: "POST",
            body: { questionId: "1.1", answer: ANSWERS["1.1"] },
            cookieMap: r1Player.cookies,
            expectedOk: (s) => s === 200 || s === 409 || s === 400,
          }),
        ]);
        for (const r of [a1, a2]) {
          if (r.status === 200 && r.json?.correct === true) r1RaceWonCount += 1;
          else r1RaceRejectedCount += 1;
        }

        // Complete 1.2, 1.3, 1.4 sequentially (5 answer calls total per team <= 6/60s)
        for (const qid of ["1.2", "1.3", "1.4"]) {
          const ansRes = await apiCall("answer_r1", "/api/answer", {
            method: "POST",
            body: { questionId: qid, answer: ANSWERS[qid] },
            cookieMap: r1Player.cookies,
          });
          if (ansRes.status !== 200 || !ansRes.json?.correct) {
            throw new Error(`R1 ${qid} failed on ${team.name}: ${ansRes.status} ${ansRes.text}`);
          }
        }

        // R2 player unlocks Round 2
        await apiCall("round_start", "/api/round/start", {
          method: "POST",
          body: {},
          cookieMap: r2Player.cookies,
        });
      })
    );
    console.log(
      `[Phase 3] R1 solved across 20 teams | Turn-guard 403s=${r1GuardBlockedCount}/20 | Lock-race winners=${r1RaceWonCount}/20, rejected=${r1RaceRejectedCount}/20`
    );

    // Phase 4: Sustained 80-VU polling (63s) + 80-VU thundering-herd burst + leaderboard checks
    console.log(`[Phase 4] Running ${(SUSTAINED_MS / 1000).toFixed(0)}s sustained 80-VU polling + 80-VU burst...`);
    const pollEnd = Date.now() + SUSTAINED_MS;
    const midSpikeAt = Date.now() + Math.floor(SUSTAINED_MS / 2);
    let spikeDone = false;

    const workerPromises = allPlayers.map(async ({ member }, idx) => {
      // Stagger initial poll cleanly just like real browsers
      await sleep(Math.floor(Math.random() * 2500));
      let loops = 0;
      while (Date.now() < pollEnd) {
        await apiCall("state_poll", "/api/state", { cookieMap: member.cookies });
        loops += 1;
        // 10 VUs also check leaderboard periodically
        if (idx % 8 === 0 && loops % 4 === 0) {
          await apiCall("leaderboard", "/api/leaderboard", { cookieMap: member.cookies });
        }
        const waitMs = 2500 + Math.floor(Math.random() * 600);
        await sleep(waitMs);
      }
    });

    const spikePromise = (async () => {
      const delay = midSpikeAt - Date.now();
      if (delay > 0) await sleep(delay);
      if (!spikeDone) {
        spikeDone = true;
        await Promise.all([
          ...allPlayers.map(({ member }) =>
            apiCall("state_burst_80", "/api/state", { cookieMap: member.cookies })
          ),
          ...teams.map((t) =>
            apiCall("leaderboard_burst", "/api/leaderboard", { cookieMap: t.members[0].cookies })
          ),
        ]);
      }
    })();

    await Promise.all([...workerPromises, spikePromise]);
    console.log(`[Phase 4] Sustained 80-VU polling + mid-run 80-VU burst complete`);

    // Phase 5: Advance test squads to Round 5 (`progress = 16`) + 80-VU simultaneous Round 5 gate + finish race
    const testTeamIds = teams.map((t) => t.id);
    const nowIso = new Date().toISOString();
    const { error: advErr } = await supabase
      .from("teams")
      .update({
        progress: 16,
        current_round_started_at: nowIso,
      })
      .in("id", testTeamIds);
    if (advErr) {
      throw new Error(`Failed advancing test teams to Round 5: ${advErr.message}`);
    }

    // Race Test 3: All 80 players hit /api/round5/authorize at the exact same time
    const authResults = await Promise.all(
      allPlayers.map(({ member }) =>
        apiCall("round5_auth", "/api/round5/authorize", {
          method: "POST",
          body: {},
          cookieMap: member.cookies,
        })
      )
    );
    const authOk = authResults.filter((r) => r.status === 200 && r.json?.success).length;
    console.log(`[Phase 5a] 80-VU simultaneous /api/round5/authorize: ${authOk}/80 succeeded`);

    // Race Test 4: All 80 players (4 teammates x 20 teams) submit 5.1..5.4 at the exact same millisecond
    const r5Results = await Promise.all(
      allPlayers.map(({ member }) => {
        const qid = member.round5QuestionId;
        return apiCall("answer_r5_race", "/api/answer", {
          method: "POST",
          body: { questionId: qid, answer: ANSWERS[qid] },
          cookieMap: member.cookies,
        });
      })
    );
    const r5Accepted = r5Results.filter((r) => r.status === 200 && r.json?.correct).length;
    const r5FinishedFlags = r5Results.filter((r) => r.json?.finished === true).length;
    console.log(
      `[Phase 5b] 80-VU simultaneous Round 5 finish race: ${r5Accepted}/80 accepted, finished flags=${r5FinishedFlags}`
    );

    // Phase 6: Full Supabase Postgres Consistency Audit on the 20 test squads
    const { data: dbTeams, error: dbTErr } = await supabase
      .from("teams")
      .select("id, name, progress, lobby_ready, started_at, finished_at, disqualified")
      .in("id", testTeamIds);
    if (dbTErr) throw dbTErr;

    const { data: dbMembers, error: dbMErr } = await supabase
      .from("team_members")
      .select("id, team_id, is_connected, round5_submitted")
      .in("team_id", testTeamIds);
    if (dbMErr) throw dbMErr;

    const { data: dbAttempts, error: dbAErr } = await supabase
      .from("attempts")
      .select("team_id, question_id, is_correct")
      .in("team_id", testTeamIds);
    if (dbAErr) throw dbAErr;

    const issues = [];
    for (const t of dbTeams) {
      if (!t.lobby_ready) issues.push(`${t.name}: lobby_ready=false`);
      if (!t.started_at) issues.push(`${t.name}: started_at=null`);
      if (t.progress !== 20) issues.push(`${t.name}: progress=${t.progress} (expected 20)`);
      if (!t.finished_at) issues.push(`${t.name}: finished_at=null`);
      if (t.disqualified) issues.push(`${t.name}: unexpected disqualified=true`);

      const tMembers = dbMembers.filter((m) => m.team_id === t.id);
      if (tMembers.length !== 4) issues.push(`${t.name}: memberCount=${tMembers.length}`);
      if (tMembers.some((m) => !m.is_connected)) issues.push(`${t.name}: disconnected member`);
      if (tMembers.some((m) => !m.round5_submitted)) issues.push(`${t.name}: unsubmitted R5 member`);

      const tAttempts = dbAttempts.filter((a) => a.team_id === t.id);
      const correctCounts = {};
      for (const a of tAttempts) {
        if (a.is_correct) {
          correctCounts[a.question_id] = (correctCounts[a.question_id] || 0) + 1;
        }
      }
      for (const qid of ["1.1", "1.2", "1.3", "1.4", "5.1", "5.2", "5.3", "5.4", "ROUND_1_RECORD", "ROUND_5_RECORD"]) {
        if ((correctCounts[qid] || 0) !== 1) {
          issues.push(`${t.name}: ${qid} correct count = ${correctCounts[qid] || 0} (expected 1)`);
        }
      }
      if ((correctCounts["TEAM_TIMEOUT_RECORD"] || 0) > 0) {
        issues.push(`${t.name}: unexpected TEAM_TIMEOUT_RECORD`);
      }
    }

    // Final leaderboard check
    const lbFinal = await apiCall("leaderboard_final", "/api/leaderboard");
    const finishedList = Array.isArray(lbFinal.json?.finishedTeams)
      ? lbFinal.json.finishedTeams
      : [];
    const lbHasTestTeams = finishedList.filter((row) =>
      String(row.name || "").includes(runTag)
    ).length;

    printMetricsTable();

    console.log("CONSISTENCY & RACE AUDIT:");
    console.log(`- Squads audited:              ${dbTeams.length}/${NUM_TEAMS}`);
    console.log(`- All squads completed (20/20): ${dbTeams.filter((t) => t.progress === 20 && t.finished_at).length}/${NUM_TEAMS}`);
    console.log(`- R1 lock race winners:        ${r1RaceWonCount}/${NUM_TEAMS} (clean rejects: ${r1RaceRejectedCount}/${NUM_TEAMS})`);
    console.log(`- R1 turn-guard blocks (403):  ${r1GuardBlockedCount}/${NUM_TEAMS}`);
    console.log(`- R5 simultaneous finish rate: ${r5Accepted}/${allPlayers.length} players accepted (finished=${r5FinishedFlags})`);
    console.log(`- Leaderboard visible squads:  ${lbHasTestTeams}/${NUM_TEAMS}`);
    console.log(`- DB invariant violations:     ${issues.length}`);
    if (issues.length > 0) {
      for (const iss of issues.slice(0, 20)) console.log(`  [VIOLATION] ${iss}`);
      process.exitCode = 1;
    } else {
      console.log(`  [PASS] 0 duplicate completions, 0 duplicate ROUND_5_RECORDs, 0 lost R5 updates!`);
    }
  } finally {
    // Phase 7: Cleanup all test squads & restore original game_state snapshot
    console.log(`\n[Phase 7] Cleaning up ${teams.length} test squads & restoring game_state...`);
    if (teams.length > 0 && Object.keys(adminCookies).length > 0) {
      await Promise.all(
        teams.map((t) =>
          apiCall("cleanup", "/api/admin/team", {
            method: "POST",
            body: { teamId: t.id, action: "delete" },
            cookieMap: { ...adminCookies },
          })
        )
      );
    }
    const { data: leftovers } = await supabase
      .from("teams")
      .select("id")
      .ilike("name", `LoadTest_%_${runTag}`);
    if (leftovers && leftovers.length > 0) {
      await supabase.from("teams").delete().in("id", leftovers.map((r) => r.id));
    }

    if (gameStateSnapshot) {
      const restore = { ...gameStateSnapshot };
      delete restore.id;
      await supabase.from("game_state").update(restore).eq("id", 1);
    }

    const { count: remainingCount } = await supabase
      .from("teams")
      .select("*", { count: "exact", head: true })
      .ilike("name", `LoadTest_%`);
    console.log(`[Phase 7] Cleanup complete. Remaining LoadTest_* squads in DB: ${remainingCount ?? 0}`);
  }
}

main().catch((err) => {
  console.error("Load test failed:", err);
  process.exit(1);
});
