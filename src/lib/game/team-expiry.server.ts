import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getOverdueDeadlineIso, TEAM_MAX_DURATION_SECONDS } from "@/lib/game/admin-utils";

export interface ExpirableTeamRow {
  id: string;
  progress: number;
  started_at: string | null;
  finished_at: string | null;
}

export interface ExpireTeamOptions {
  nowMs?: number;
  pausedOffsetSeconds?: number;
  gameStatus?: string;
}

/**
 * Atomically marks an overdue squad as failed at its exact 100-minute deadline
 * (`started_at + 100m`) and records `TEAM_TIMEOUT_RECORD` once.
 * Returns the resolved `finished_at` ISO timestamp if expired, or `null` otherwise.
 */
export async function expireTeamIfOverdue(
  supabase: SupabaseClient,
  team: ExpirableTeamRow,
  options: ExpireTeamOptions = {}
): Promise<string | null> {
  if (options.gameStatus === "paused") return null;

  const deadlineIso = getOverdueDeadlineIso({
    startedAt: team.started_at,
    finishedAt: team.finished_at,
    progress: team.progress,
    nowMs: options.nowMs,
    pausedOffsetSeconds: options.pausedOffsetSeconds,
  });
  if (!deadlineIso) return null;

  const currentRound = Math.min(5, Math.floor(team.progress / 4) + 1);
  const { data: timedOutRows } = await supabase
    .from("teams")
    .update({ finished_at: deadlineIso })
    .eq("id", team.id)
    .is("finished_at", null)
    .lt("progress", 20)
    .select("id");

  if (timedOutRows && timedOutRows.length > 0) {
    await supabase.from("attempts").insert({
      team_id: team.id,
      question_id: "TEAM_TIMEOUT_RECORD",
      answer_given: JSON.stringify({
        reason: "100m_limit",
        round: currentRound,
        progress: team.progress,
        elapsedSeconds: TEAM_MAX_DURATION_SECONDS,
      }),
      is_correct: false,
    });
  }

  return deadlineIso;
}

/**
 * Batch-closes any active squads that exceeded their 100-minute cap even if all
 * squad members disconnected before triggering `/api/state` or `/api/answer`.
 */
export async function expireOverdueTeams<T extends ExpirableTeamRow>(
  supabase: SupabaseClient,
  teams: T[],
  options: ExpireTeamOptions = {}
): Promise<T[]> {
  if (options.gameStatus === "paused" || teams.length === 0) return teams;

  const nowMs = options.nowMs ?? Date.now();
  const overdue = teams.filter(
    (t) =>
      getOverdueDeadlineIso({
        startedAt: t.started_at,
        finishedAt: t.finished_at,
        progress: t.progress,
        nowMs,
        pausedOffsetSeconds: options.pausedOffsetSeconds,
      }) !== null
  );

  if (overdue.length === 0) return teams;

  const settled = await Promise.all(
    overdue.map(async (t) => {
      const deadlineIso = await expireTeamIfOverdue(supabase, t, {
        nowMs,
        pausedOffsetSeconds: options.pausedOffsetSeconds,
        gameStatus: options.gameStatus,
      });
      return { id: t.id, deadlineIso };
    })
  );

  const resolvedById = new Map(
    settled
      .filter((entry): entry is { id: string; deadlineIso: string } => Boolean(entry.deadlineIso))
      .map((entry) => [entry.id, entry.deadlineIso])
  );

  return teams.map((t) => {
    const fin = resolvedById.get(t.id);
    return fin ? { ...t, finished_at: fin } : t;
  });
}
