import type { Express } from "express";
import type { Server } from "http";
import { WebSocketServer, WebSocket } from "ws";
import { storage } from "./storage";
import { api } from "@shared/routes";
import { WS_EVENTS, type GameState, type GameAction, type Player, type Message, userMfa, users, MAX_PLAYERS_PER_ROOM, END_SCREEN_REACTIONS } from "@shared/schema";
import { db, pool, lockDownTableFromPublicApi } from "./db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { randomUUID, pbkdf2Sync, randomBytes, timingSafeEqual, createHmac } from "crypto";
import { sendEmail, generateSixDigitCode, build2FAEmailHtml } from "./emailService";
import rateLimit from "express-rate-limit";
import { createClient } from "@supabase/supabase-js";

// Safety net: this file schedules a lot of game logic via bare setTimeout
// callbacks (phase transitions, bot actions, delayed win-condition
// broadcasts) with no per-call .catch(). An exception thrown inside any of
// those becomes an unhandled promise rejection, which on Node's default
// behavior crashes the entire process — killing every room's in-memory game
// state at once, not just the one that hit the edge case, and requiring a
// full redeploy/restart to recover (a client-side reload does nothing,
// since the room's server-side timer is simply gone). Log instead of
// crashing so one bad edge case in one room can't take the whole server
// down; advancePhase (the most impactful spot) additionally retries itself
// on failure — see the comment there.
process.on('unhandledRejection', (reason) => {
  console.error('[Unhandled Rejection] Kept server alive despite:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception] Kept server alive despite:', err);
});

// Server-side Supabase client used ONLY to verify access tokens (auth.getUser).
// Uses the service role key when available (bypasses RLS, needed for reliable
// token verification server-side); falls back to the anon key if that's all
// that's configured, which still works for verifying a token's own identity.
const supabaseAdmin = (process.env.SUPABASE_URL && (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY))
  ? createClient(process.env.SUPABASE_URL, (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY) as string, {
      auth: { autoRefreshToken: false, persistSession: false },
    })
  : null;

// Verifies the caller's Supabase access token (sent as `Authorization: Bearer <token>`)
// and returns the VERIFIED user id — never trust a client-supplied supabaseUserId
// for anything that reads/writes another account's data. Returns null (and the
// route should respond 401) if the token is missing, invalid, or expired.
async function getVerifiedSupabaseUserId(req: any): Promise<string | null> {
  if (!supabaseAdmin) {
    console.error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured — cannot verify auth tokens");
    return null;
  }
  const authHeader = req.headers?.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!token) return null;
  try {
    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !data?.user) return null;
    return data.user.id;
  } catch (err) {
    console.error("Token verification error:", err);
    return null;
  }
}

// Security fix (#1 / #3): a valid Supabase JWT only proves the password was
// correct — it says nothing about whether this app's own custom 2FA step was
// completed, because that was previously tracked with nothing but a
// client-side localStorage flag ("mafia_2fa_passed") that no server code
// ever read. An attacker with just the password could skip straight past
// /2fa-verify and use the JWT against any authenticated API.
//
// This mints a short-lived, server-signed token when /api/auth/2fa/verify
// succeeds. requireVerifiedUser() below is a drop-in replacement for
// getVerifiedSupabaseUserId() that additionally requires that token — via
// an `x-mfa-token` header — for any account that has 2FA enabled. Accounts
// without 2FA enabled are unaffected.
//
// Applied so far to the Stripe checkout routes (the highest-value target,
// and ones where both the server route and every client caller are known
// and updated together in this pass, so nothing breaks silently). Rolling
// this out to other routes needs the client files that call them, updated
// in the same pass, or a central fetch wrapper — see the write-up at the
// end of this security pass for exactly what's needed to extend it further.
if (!process.env.MFA_TOKEN_SECRET) {
  console.warn("MFA_TOKEN_SECRET not set — using a random per-boot secret. Set this env var in production so MFA tokens survive a server restart/deploy instead of forcing re-verification.");
}
const MFA_TOKEN_SECRET = process.env.MFA_TOKEN_SECRET || randomBytes(32).toString("hex");
const MFA_TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

function mintMfaToken(supabaseUserId: string): string {
  const expires = Date.now() + MFA_TOKEN_TTL_MS;
  const sig = createHmac("sha256", MFA_TOKEN_SECRET).update(`${supabaseUserId}.${expires}`).digest("hex");
  return `${expires}.${sig}`;
}

function verifyMfaToken(token: string, supabaseUserId: string): boolean {
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [expiresStr, sig] = parts;
  const expires = parseInt(expiresStr, 10);
  if (!Number.isFinite(expires) || Date.now() > expires) return false;
  const expectedSig = createHmac("sha256", MFA_TOKEN_SECRET).update(`${supabaseUserId}.${expires}`).digest("hex");
  const a = Buffer.from(sig, "hex");
  const b = Buffer.from(expectedSig, "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// Drop-in replacement for getVerifiedSupabaseUserId that also enforces the
// 2FA-verified-this-session check for accounts that have 2FA enabled.
// Returns { supabaseUserId } on success, or { status, message } to send
// straight back as the HTTP response on failure.
async function requireVerifiedUser(req: any): Promise<{ supabaseUserId: string } | { status: number; message: string }> {
  const supabaseUserId = await getVerifiedSupabaseUserId(req);
  if (!supabaseUserId) return { status: 401, message: "Not authenticated" };
  const [mfa] = await db.select().from(userMfa).where(eq(userMfa.supabaseUserId, supabaseUserId));
  if (mfa?.isEnabled) {
    const mfaToken = req.headers?.["x-mfa-token"];
    if (!mfaToken || typeof mfaToken !== "string" || !verifyMfaToken(mfaToken, supabaseUserId)) {
      return { status: 401, message: "2FA verification required" };
    }
  }
  return { supabaseUserId };
}

// Room creation: no more than 10 rooms per IP every 10 minutes — enough for
// normal use (replays, multiple friend groups) but stops one person from
// scripting hundreds of rooms.
const roomCreateLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many rooms created from this network. Please wait a few minutes and try again." },
});

// Security fix (#7/#9): room join and room-state lookup had no rate limit
// at all — only creation did — so even with 6-character codes (see
// generateRoomCode in storage.ts), scanning was only bounded by how fast an
// attacker could fire requests. This doesn't stop a slow, patient scan, but
// it makes the fast bulk-enumeration attack the scan flagged impractical.
const roomJoinLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many join attempts from this network. Please wait a few minutes and try again." },
});
const roomLookupLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Please wait a moment and try again." },
});


const twoFaVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many verification attempts. Please wait 15 minutes and try again." },
});

// Login (password + the 2FA-gated login step): also brute-forceable, same treatment.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many login attempts. Please wait 15 minutes and try again." },
});

// Password hashing helpers
// Security fix: was 1,000 PBKDF2 iterations (far below current guidance) and
// a plain `===` comparison (timing side-channel). New hashes use 210,000
// iterations (OWASP's current PBKDF2-HMAC-SHA512 baseline) in a
// self-describing "iterations:salt:hash" format. Old hashes — stored as
// plain "salt:hash" at the old fixed 1,000 iterations — still verify
// correctly (no existing account gets locked out); see the login route
// below for the transparent upgrade-on-next-login step.
const PBKDF2_ITERATIONS = 210_000;
const LEGACY_PBKDF2_ITERATIONS = 1000;

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, 64, 'sha512').toString('hex');
  return `${PBKDF2_ITERATIONS}:${salt}:${hash}`;
}

function verifyPassword(password: string, storedValue: string): boolean {
  const parts = storedValue.split(':');
  const [iterations, salt, storedHash] = parts.length === 3
    ? [parseInt(parts[0], 10), parts[1], parts[2]]
    : [LEGACY_PBKDF2_ITERATIONS, parts[0], parts[1]];
  if (!salt || !storedHash || !Number.isFinite(iterations)) return false;
  const testHash = pbkdf2Sync(password, salt, iterations, 64, 'sha512');
  const stored = Buffer.from(storedHash, 'hex');
  if (testHash.length !== stored.length) return false;
  return timingSafeEqual(testHash, stored);
}

// True if a stored hash is still in the old low-iteration format, so the
// login route can quietly re-hash it with the new parameters once the
// plaintext password is available (right after a successful verify).
function isLegacyPasswordHash(storedValue: string): boolean {
  return storedValue.split(':').length !== 3;
}

// Game Logic Helpers
// Canonical night phase order. A phase is only entered if at least one
// living player actually holds that role — otherwise it's skipped, so a
// game with no Doctor never shows/waits on a "Doctor" timer, etc.
const NIGHT_ROLE_ORDER = ["bodyguard", "mafia", "vigilante", "doctor", "detective"] as const;

// Some rooms can have more than one Mafia, Doctor, Detective, Bodyguard, or
// Vigilante. Previously, the phase advanced the instant the FIRST player with
// that role acted — leaving any other teammate's UI stuck "waiting" forever
// once the phase had already moved on underneath them (looked like a freeze).
// Now we only advance once every living holder of that role has acted.
function haveAllRoleHoldersActed(players: Player[], role: string, actionMap: Map<number, number>): boolean {
  const actors = players.filter((p) => p.role === role && p.isAlive);
  return actors.length > 0 && actors.every((p) => actionMap.has(p.id));
}

function getFirstNightPhase(players: Player[]): string {
  for (const role of NIGHT_ROLE_ORDER) {
    if (players.some((p) => p.role === role && p.isAlive)) return role;
  }
  return "mafia"; // mafiaCount >= 1 is enforced at settings time, so this is unreachable in practice
}

// Returns the next night phase after `currentPhase` that has a living role
// holder, or null if there are no more night roles left to act — meaning
// the night is over and it's time to resolve/advance to Day.
function getNextNightPhase(currentPhase: string, players: Player[]): string | null {
  const idx = NIGHT_ROLE_ORDER.indexOf(currentPhase as any);
  for (let i = idx + 1; i < NIGHT_ROLE_ORDER.length; i++) {
    const role = NIGHT_ROLE_ORDER[i];
    if (players.some((p) => p.role === role && p.isAlive)) return role;
  }
  return null;
}

// Resolves who (if anyone) gets voted out from a day-phase vote tally.
// Previously this just took whichever target's count was strictly greater
// than the running max — on an actual tie, that silently elected whoever
// happened to be inserted into the Map first, instead of the classic Mafia
// rule that a tie means nobody is eliminated. Fixed here to properly detect
// ties among the vote leaders.
//
// On top of that: if the full tally (humans + bots) is tied, we re-check
// using only human votes before giving up and calling it a no-elimination
// tie. Bots vote close to randomly, so with enough of them in a room they
// can easily pad out a mirrored/split vote that manufactures a tie even
// when the humans playing clearly agreed on a target — a tie should be a
// human disagreement, not bot noise.
function resolveVoteOutcome(roomId: number, voteCounts: Map<number, number>, votesMap: Map<number, number>, players: Player[]): number {
  let maxVotes = 0;
  let leaders: number[] = [];
  voteCounts.forEach((count, id) => {
    if (count > maxVotes) { maxVotes = count; leaders = [id]; }
    else if (count === maxVotes && maxVotes > 0) { leaders.push(id); }
  });
  if (leaders.length === 0) return -1;
  if (leaders.length === 1) return leaders[0];

  const humanVoteCounts = new Map<number, number>();
  votesMap.forEach((targetId: number, voterId: number) => {
    const voter = players.find((p) => p.id === voterId);
    if (!voter || voter.isBot) return;
    const weight = mayorRevealed.get(roomId)?.has(voter.id) ? 2 : 1;
    humanVoteCounts.set(targetId, (humanVoteCounts.get(targetId) || 0) + weight);
  });
  let humanMax = 0;
  let humanLeaders: number[] = [];
  for (const id of leaders) {
    const c = humanVoteCounts.get(id) || 0;
    if (c > humanMax) { humanMax = c; humanLeaders = [id]; }
    else if (c === humanMax && humanMax > 0) humanLeaders.push(id);
  }
  return humanLeaders.length === 1 ? humanLeaders[0] : -1;
}

function getNightPhaseDuration(phase: string, settings: any): number {
  const map: Record<string, number> = {
    bodyguard: settings.bodyguardDuration,
    mafia: settings.mafiaDuration,
    vigilante: settings.vigilanteDuration,
    doctor: settings.doctorDuration,
    detective: settings.detectiveDuration,
  };
  // Floor at 5s even for rooms whose settings predate the hard-minimum
  // enforcement added at creation/update time (old DB rows could still hold
  // a 0 or near-0 value) — a near-instant night phase can spiral into rapid
  // repeated phase advances.
  return Math.max((map[phase] ? map[phase] * 1000 : 0) || 15000, 5000);
}

// Security fix (#8): strips sessionId and supabaseUserId from every player
// except `selfId` (or all of them, if selfId is undefined/null — e.g. the
// REST endpoint's anonymous-observer case). sessionId is the sole bearer
// credential for the WS 'join' action and GET /api/players/:sessionId/credits;
// supabaseUserId is an account identifier. Neither should ever reach anyone
// but the player they belong to. Used by both broadcastState and
// GET /api/rooms/:code so the two serialization paths can't drift apart.
function redactPrivateFields(players: Player[], selfId?: number | null): Player[] {
  return players.map((p) => {
    if (selfId != null && p.id === selfId) return p;
    const { sessionId, supabaseUserId, ...rest } = p as any;
    return rest as Player;
  });
}

// Every active (non-spectator) player gets a fully random role, decided
// once here at game start — NOT first-come-first-served by join order.
// The role pool (mafia/detective/etc. per the room's configured counts,
// padded with civilian up to the player count) is Fisher-Yates shuffled
// before being handed out, so joining earlier or later than other players
// has zero effect on your odds of any particular role.
function assignRoles(players: Player[], settings: any) {
  const roles: string[] = [];
  for (let i = 0; i < settings.mafiaCount; i++) roles.push("mafia");
  for (let i = 0; i < settings.detectiveCount; i++) roles.push("detective");
  for (let i = 0; i < settings.doctorCount; i++) roles.push("doctor");
  for (let i = 0; i < (settings.bodyguardCount || 0); i++) roles.push("bodyguard");
  for (let i = 0; i < (settings.vigilanteCount || 0); i++) roles.push("vigilante");
  for (let i = 0; i < (settings.mayorCount || 0); i++) roles.push("mayor");
  for (let i = 0; i < (settings.jesterCount || 0); i++) roles.push("jester");
  while (roles.length < players.length) roles.push("civilian");

  for (let i = roles.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [roles[i], roles[j]] = [roles[j], roles[i]];
  }

  return players.map((p, i) => ({ ...p, role: roles[i] }));
}

// Builds "X was voted out/killed. They were {article} {role}." with the right
// article/language. "the" (definite) only when this game has exactly one
// player with that role; otherwise "a"/"an" (indefinite), since e.g. "the
// civilian" is wrong when several players are civilians.
function buildRoleRevealSentence(victimName: string, role: string, allPlayers: Player[], lang: string, action: "voted" | "killed" = "voted", showRole: boolean = true): string {
  const roleCount = allPlayers.filter(p => p.role === role).length;
  const isUnique = roleCount <= 1;

  if (lang === "es") {
    const esRole: Record<string, string> = { mafia: "mafioso", detective: "detective", doctor: "médico", civilian: "civil", bodyguard: "guardaespaldas", vigilante: "vigilante", mayor: "alcalde", jester: "bufón" };
    const name = esRole[role] || role;
    const article = isUnique ? "el" : "un";
    const verb = action === "killed" ? "fue asesinado" : "fue eliminado por votación";
    if (!showRole) return `${victimName} ${verb}.`;
    return `${victimName} ${verb}. Era ${article} ${name}.`;
  }

  if (lang === "fr") {
    // All role names here happen to be masculine nouns, so a single
    // le/un article works without needing per-word gender tracking.
    const frRole: Record<string, string> = { mafia: "mafieux", detective: "détective", doctor: "médecin", civilian: "civil", bodyguard: "garde du corps", vigilante: "justicier", mayor: "maire", jester: "bouffon" };
    const name = frRole[role] || role;
    const article = isUnique ? "le" : "un";
    const verb = action === "killed" ? "a été tué" : "a été éliminé par vote";
    if (!showRole) return `${victimName} ${verb}.`;
    return `${victimName} ${verb}. C'était ${article} ${name}.`;
  }

  if (lang === "pt-BR") {
    const ptRole: Record<string, string> = { mafia: "mafioso", detective: "detetive", doctor: "médico", civilian: "civil", bodyguard: "guarda-costas", vigilante: "vigilante", mayor: "prefeito", jester: "bobo da corte" };
    const name = ptRole[role] || role;
    const article = isUnique ? "o" : "um";
    const verb = action === "killed" ? "foi morto" : "foi eliminado pela votação";
    if (!showRole) return `${victimName} ${verb}.`;
    return `${victimName} ${verb}. Era ${article} ${name}.`;
  }

  if (lang === "zh-CN" || lang === "zh-TW") {
    const isTW = lang === "zh-TW";
    const zhRole: Record<string, string> = isTW
      ? { mafia: "黑手黨", detective: "偵探", doctor: "醫生", civilian: "平民", bodyguard: "保鏢", vigilante: "義警", mayor: "市長", jester: "小丑" }
      : { mafia: "黑手党", detective: "侦探", doctor: "医生", civilian: "平民", bodyguard: "保镖", vigilante: "义警", mayor: "市长", jester: "小丑" };
    const name = zhRole[role] || role;
    const verb = isTW
      ? (action === "killed" ? "被殺害了" : "被投票淘汰了")
      : (action === "killed" ? "被杀害了" : "被投票淘汰了");
    if (!showRole) return `${victimName}${verb}。`;
    return `${victimName}${verb}。${isTW ? "身分是" : "身份是"}${name}。`;
  }

  const enRole: Record<string, string> = { mafia: "mafia", detective: "detective", doctor: "doctor", civilian: "civilian", bodyguard: "bodyguard", vigilante: "vigilante", mayor: "mayor", jester: "jester" };
  const name = enRole[role] || role;
  const article = isUnique ? "the" : (/^[aeiou]/i.test(name) ? "an" : "a");
  const verb = action === "killed" ? "was killed" : "was voted out";
  if (!showRole) return `${victimName} ${verb}.`;
  return `${victimName} ${verb}. They were ${article} ${name}.`;
}

const gameHistory = new Map<number, any[]>();

// Per-game activity, used only to gate referral payouts (see "Referral
// fraud prevention" below). Cleared in finalizeGameEnd alongside gameActions.
const gameActivity = new Map<number, Map<number, { messages: number; votes: number }>>();
function bumpActivity(roomId: number, playerId: number, field: "messages" | "votes") {
  if (!gameActivity.has(roomId)) gameActivity.set(roomId, new Map());
  const roomMap = gameActivity.get(roomId)!;
  if (!roomMap.has(playerId)) roomMap.set(playerId, { messages: 0, votes: 0 });
  roomMap.get(playerId)![field]++;
}

// Distinct reporters per (room, target) this game. 2+ different reporters in
// the same game counts as one confirmed AFK incident on that account.
const afkReports = new Map<number, Map<number, Set<number>>>();

// New-role state (Vigilante/Mayor/Bodyguard), all per-room, reset when a
// fresh game starts and cleared when it ends.
const vigilanteBullets = new Map<number, Map<number, number>>();       // roomId -> playerId -> bullets left (starts at 2)
const mayorRevealed = new Map<number, Set<number>>();                  // roomId -> set of playerIds who've revealed
// roomId -> { commandTarget, avoidTargets }. "you select X" in mafia chat sets
// commandTarget and immediately points every bot at X. "I pick X" adds X to
// avoidTargets so bots pick someone else instead of piling onto the same
// target the human already claimed. Cleared every time a new mafia phase starts.
const mafiaChatHints = new Map<number, { commandTarget?: number; avoidTargets: Set<number> }>();
const vigilanteGuiltPending = new Map<number, number>();               // roomId -> vigilante playerId who must die from guilt next night
// Feature: Spectator "Crowd Favorite" vote. Dead players / late-joining
// spectators have no stake left in the outcome — this gives them something
// to do besides watch: a cosmetic, non-binding pick for who they think is
// playing best, tallied and revealed alongside the winner at game end.
const crowdFavoriteVotes = new Map<number, Map<number, number>>();     // roomId -> voterId -> targetId

// Small dictionary for the recurring system/chat messages that aren't part
// of the bot dialogue pools (game-end announcements, night summary, etc.)
const SYSTEM_MESSAGES: Record<string, { en: string; es: string; fr: string; "pt-BR": string; "zh-CN": string; "zh-TW": string }> = {
  votingResultsHeader: { en: "Voting Results: ", es: "Resultados de la votación: ", fr: "Résultats du vote : ", "pt-BR": "Resultados da Votação: ", "zh-CN": "投票结果：", "zh-TW": "投票結果：" },
  votedForLine: { en: "{voter} voted for {target}. ", es: "{voter} votó por {target}. ", fr: "{voter} a voté pour {target}. ", "pt-BR": "{voter} votou em {target}. ", "zh-CN": "{voter} 投票给了 {target}。", "zh-TW": "{voter} 投票給了 {target}。" },
  noOneVotedOut: { en: "No one was voted out today.", es: "Nadie fue eliminado por votación hoy.", fr: "Personne n'a été éliminé par vote aujourd'hui.", "pt-BR": "Ninguém foi eliminado pela votação hoje.", "zh-CN": "今天没有人被投票淘汰。", "zh-TW": "今天沒有人被投票淘汰。" },
  mafiaEliminatedCiviliansWin: { en: "The Mafia has been eliminated! Civilians win!", es: "¡La mafia ha sido eliminada! ¡Ganan los civiles!", fr: "La Mafia a été éliminée ! Les civils gagnent !", "pt-BR": "A Máfia foi eliminada! Os civis vencem!", "zh-CN": "黑手党已被消灭！平民获胜！", "zh-TW": "黑手黨已被消滅！平民獲勝！" },
  mafiaTookOverMafiaWins: { en: "The Mafia has taken over! Mafia wins!", es: "¡La mafia ha tomado el control! ¡Gana la mafia!", fr: "La Mafia a pris le contrôle ! La Mafia gagne !", "pt-BR": "A Máfia assumiu o controle! A Máfia vence!", "zh-CN": "黑手党已经控制局面！黑手党获胜！", "zh-TW": "黑手黨已經控制局面！黑手黨獲勝！" },
  detectiveDiscoveredMafia: { en: "The detective discovered the Mafia! {name} was the killer. Civilians win!", es: "¡El detective descubrió a la mafia! {name} era el asesino. ¡Ganan los civiles!", fr: "Le détective a découvert la Mafia ! {name} était le tueur. Les civils gagnent !", "pt-BR": "O detetive descobriu a Máfia! {name} era o assassino. Os civis vencem!", "zh-CN": "侦探发现了黑手党！{name} 就是凶手。平民获胜！", "zh-TW": "偵探發現了黑手黨！{name} 就是兇手。平民獲勝！" },
  mafiaFailedDoctorSaved: { en: "The mafia tried to kill someone, but the doctor saved them!", es: "La mafia intentó matar a alguien, ¡pero el médico lo salvó!", fr: "La Mafia a essayé de tuer quelqu'un, mais le médecin l'a sauvé !", "pt-BR": "A Máfia tentou matar alguém, mas o médico salvou a pessoa!", "zh-CN": "黑手党试图杀人，但医生救了他们！", "zh-TW": "黑手黨試圖殺人，但醫生救了他們！" },
  nothingHappenedNight: { en: "Nothing happened during the night.", es: "No pasó nada durante la noche.", fr: "Il ne s'est rien passé pendant la nuit.", "pt-BR": "Nada aconteceu durante a noite.", "zh-CN": "夜晚什么都没发生。", "zh-TW": "夜晚什麼都沒發生。" },
  nightHasEnded: { en: "The night has ended. ", es: "La noche ha terminado. ", fr: "La nuit est terminée. ", "pt-BR": "A noite terminou. ", "zh-CN": "夜晚已经结束。", "zh-TW": "夜晚已經結束。" },
  bodyguardDied: { en: "{name} threw themselves in front of an attack protecting someone — and died a hero. ", es: "{name} se interpuso en un ataque para proteger a alguien y murió como un héroe. ", fr: "{name} s'est jeté devant une attaque pour protéger quelqu'un — et est mort en héros. ", "pt-BR": "{name} se jogou na frente de um ataque para proteger alguém — e morreu como herói. ", "zh-CN": "{name} 挺身挡下攻击保护了别人——英勇牺牲。", "zh-TW": "{name} 挺身擋下攻擊保護了別人——英勇犧牲。" },
  attackerRetaliated: { en: "The attacker didn't survive the counterattack. ", es: "El atacante no sobrevivió al contraataque. ", fr: "L'attaquant n'a pas survécu à la contre-attaque. ", "pt-BR": "O atacante não sobreviveu ao contra-ataque. ", "zh-CN": "袭击者没能在反击中存活。", "zh-TW": "襲擊者沒能在反擊中存活。" },
  vigilanteGuiltDied: { en: "{name} couldn't live with shooting an innocent person and died of guilt.", es: "{name} no pudo vivir con haber disparado a un inocente y murió de culpa.", fr: "{name} n'a pas pu vivre avec le fait d'avoir tué un innocent et est mort de culpabilité.", "pt-BR": "{name} não conseguiu viver com ter atirado em um inocente e morreu de culpa.", "zh-CN": "{name} 无法承受误杀无辜者的愧疚，最终自尽。", "zh-TW": "{name} 無法承受誤殺無辜者的愧疚，最終自盡。" },
  jesterWinsTitle: { en: "The Jester Wins!", es: "¡El bufón gana!", fr: "Le Bouffon gagne !", "pt-BR": "O Bobo da Corte vence!", "zh-CN": "小丑获胜！", "zh-TW": "小丑獲勝！" },
  jesterWinsBody: { en: "{name} wanted to be voted out, and it worked! The Jester wins on their own — the game continues for everyone else.", es: "¡{name} quería ser eliminado por votación, y funcionó! El bufón gana por su cuenta — el juego continúa para los demás.", fr: "{name} voulait être éliminé par vote, et ça a marché ! Le Bouffon gagne seul — la partie continue pour les autres.", "pt-BR": "{name} queria ser eliminado pela votação, e funcionou! O Bobo da Corte vence sozinho — o jogo continua para os demais.", "zh-CN": "{name} 想被投票淘汰，成功了！小丑单独获胜——游戏对其他人继续进行。", "zh-TW": "{name} 想被投票淘汰，成功了！小丑單獨獲勝——遊戲對其他人繼續進行。" },
  mayorRevealedTitle: { en: "The Mayor Has Revealed!", es: "¡El alcalde se ha revelado!", fr: "Le Maire s'est révélé !", "pt-BR": "O Prefeito se revelou!", "zh-CN": "市长已现身！", "zh-TW": "市長已現身！" },
  mayorRevealedBody: { en: "{name} publicly revealed as the Mayor! Their vote now counts double — but they can no longer be healed or protected.", es: "¡{name} se reveló públicamente como el alcalde! Su voto ahora cuenta doble, pero ya no puede ser curado ni protegido.", fr: "{name} s'est révélé publiquement comme le Maire ! Son vote compte désormais double — mais il ne peut plus être soigné ni protégé.", "pt-BR": "{name} se revelou publicamente como o Prefeito! Seu voto agora conta em dobro — mas ele não pode mais ser curado ou protegido.", "zh-CN": "{name} 公开揭示自己是市长！其投票现在算两票——但不能再被治疗或保护。", "zh-TW": "{name} 公開揭示自己是市長！其投票現在算兩票——但不能再被治療或保護。" },
  cannotTargetRevealedMayor: { en: "The Mayor has revealed and can no longer be healed or protected.", es: "El alcalde se ha revelado y ya no puede ser curado ni protegido.", fr: "Le Maire s'est révélé et ne peut plus être soigné ni protégé.", "pt-BR": "O Prefeito se revelou e não pode mais ser curado ou protegido.", "zh-CN": "市长已现身，不能再被治疗或保护。", "zh-TW": "市長已現身，不能再被治療或保護。" },
  noBulletsLeft: { en: "You're out of bullets.", es: "Te quedaste sin balas.", fr: "Vous n'avez plus de balles.", "pt-BR": "Você ficou sem balas.", "zh-CN": "您没有子弹了。", "zh-TW": "您沒有子彈了。" },
  targetLockedTitle: { en: "Target Locked", es: "Objetivo bloqueado", fr: "Cible verrouillée", "pt-BR": "Alvo Bloqueado", "zh-CN": "目标已锁定", "zh-TW": "目標已鎖定" },
  targetLockedBody: { en: "You have targeted {name} for elimination.", es: "Has marcado a {name} para la eliminación.", fr: "Vous avez ciblé {name} pour élimination.", "pt-BR": "Você marcou {name} para eliminação.", "zh-CN": "您已将 {name} 标记为消灭目标。", "zh-TW": "您已將 {name} 標記為消滅目標。" },
  chatErrorTitle: { en: "Error", es: "Error", fr: "Erreur", "pt-BR": "Erro", "zh-CN": "错误", "zh-TW": "錯誤" },
  mafiaCommandAcknowledged: { en: "🎯 The crew is now targeting {name}.", es: "🎯 El equipo ahora tiene como objetivo a {name}.", fr: "🎯 L'équipe cible maintenant {name}.", "pt-BR": "🎯 A equipe agora está mirando em {name}.", "zh-CN": "🎯 团队现在正以 {name} 为目标。", "zh-TW": "🎯 團隊現在正以 {name} 為目標。" },
  mafiaAvoidAcknowledged: { en: "📝 Noted — the crew will leave {name} to you.", es: "📝 Anotado — el equipo te dejará a {name} a ti.", fr: "📝 Noté — l'équipe vous laissera {name}.", "pt-BR": "📝 Anotado — a equipe deixará {name} para você.", "zh-CN": "📝 已记下——团队会把 {name} 留给你处理。", "zh-TW": "📝 已記下——團隊會把 {name} 留給你處理。" },
  mafiaCommandToastTitle: { en: "Target Set", es: "Objetivo establecido", fr: "Cible définie", "pt-BR": "Alvo Definido", "zh-CN": "目标已设定", "zh-TW": "目標已設定" },
  mafiaAvoidToastTitle: { en: "Noted", es: "Anotado", fr: "Noté", "pt-BR": "Anotado", "zh-CN": "已记下", "zh-TW": "已記下" },
  chatErrorBody: { en: "Failed to send message", es: "No se pudo enviar el mensaje", fr: "Échec de l'envoi du message", "pt-BR": "Falha ao enviar mensagem", "zh-CN": "消息发送失败", "zh-TW": "訊息傳送失敗" },
  deadCantSpeakTitle: { en: "🪦 Silence from Beyond", es: "🪦 Silencio desde el más allá", fr: "🪦 Silence d'outre-tombe", "pt-BR": "🪦 Silêncio do Além", "zh-CN": "🪦 来自阴间的沉默", "zh-TW": "🪦 來自陰間的沉默" },
  deadCantSpeakBody: { en: "The dead cannot speak and risk snitching...", es: "Los muertos no pueden hablar ni arriesgarse a delatar...", fr: "Les morts ne peuvent pas parler et risquer de moucharder...", "pt-BR": "Os mortos não podem falar e arriscar dedurar...", "zh-CN": "死者不能说话，以免泄露天机……", "zh-TW": "死者不能說話，以免洩露天機……" },
  voteRegisteredTitle: { en: "Vote Registered", es: "Voto registrado", fr: "Vote enregistré", "pt-BR": "Voto Registrado", "zh-CN": "投票已记录", "zh-TW": "投票已記錄" },
  voteRegisteredBody: { en: "Your vote has been recorded.", es: "Tu voto ha sido registrado.", fr: "Votre vote a été enregistré.", "pt-BR": "Seu voto foi registrado.", "zh-CN": "您的投票已被记录。", "zh-TW": "您的投票已被記錄。" },
  protectionAppliedTitle: { en: "Protection Applied", es: "Protección aplicada", fr: "Protection appliquée", "pt-BR": "Proteção Aplicada", "zh-CN": "保护已生效", "zh-TW": "保護已生效" },
  protectionAppliedBody: { en: "You are protecting {name} tonight.", es: "Estás protegiendo a {name} esta noche.", fr: "Vous protégez {name} ce soir.", "pt-BR": "Você está protegendo {name} esta noite.", "zh-CN": "您今晚正在保护 {name}。", "zh-TW": "您今晚正在保護 {name}。" },
};

// SUPPORTED_LANGS/normalizeLang are the single source of truth for "is this
// a language we actually have content for" — used by SYSTEM_MESSAGES,
// buildRoleRevealSentence, and every bot-dialogue pool (DEATH_STORIES,
// BOT_MESSAGES, GRAVEYARD_BOT_LINES, ECHO_PREFIXES, and the keyword-
// detection banks in classifyMessage) below.
const SUPPORTED_LANGS = ["en", "es", "fr", "pt-BR", "zh-CN", "zh-TW"] as const;
function normalizeLang(lang: unknown): typeof SUPPORTED_LANGS[number] {
  return (SUPPORTED_LANGS as readonly string[]).includes(lang as string) ? (lang as typeof SUPPORTED_LANGS[number]) : "en";
}

function sysMsg(key: keyof typeof SYSTEM_MESSAGES, lang: string, vars?: Record<string, string>): string {
  const entry = SYSTEM_MESSAGES[key];
  let text = entry[normalizeLang(lang)];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) text = text.split(`{${k}}`).join(v);
  }
  return text;
}

// Matches common.systemName in en.json/es.json — the display name shown on
// system chat messages (deaths, vote results, etc.), localized per room.
function sysName(lang: string | undefined): string {
  const names: Record<string, string> = { en: "System", es: "Sistema", fr: "Système", "pt-BR": "Sistema", "zh-CN": "系统", "zh-TW": "系統" };
  return names[normalizeLang(lang)];
}


const DEATH_STORIES = [
  "{name} was found floating in the harbor, wearing concrete shoes that definitely weren't fashionable.",
  "{name} answered a knock at the door and never came back to finish dinner.",
  "A black sedan pulled up beside {name}'s car, and only one drove away.",
  "{name} was caught skimming from the family's books — the accountant's job is a dangerous one.",
  "Someone left a message for {name} inside a fish wrapped in newspaper. It was not a good sign.",
  "{name} took one too many meetings in dark alleys and didn't walk out of the last one.",
  "The last anyone heard from {name} was a gunshot echoing from the warehouse district.",
  "{name} tried to double-cross the wrong crew and paid the family's oldest toll.",
  "A single rose was left where {name} used to sit. Nobody asked who sent it.",
  "{name} was last seen getting into a car that wasn't theirs, and never seen again.",
  "The docks were quiet that night — quiet enough to hide what happened to {name}.",
  "{name} talked to the wrong reporter, and the family doesn't tolerate loose lips.",
  "Somebody tampered with {name}'s brakes on the old bridge road.",
  "{name} was found slumped in a back booth, their coffee gone cold beside them.",
  "The family's enforcer paid {name} a visit, and only one of them left the room.",
  "{name} tried to skip town with the family's money. The family has a long memory.",
  "A single bullet, a quiet street, and {name} never made it home.",
  "{name} was seen arguing with a stranger in a long coat. Neither was seen again — except one.",
  "The safe was empty, and so was the chair where {name} used to sit.",
  "{name} made a call that should have stayed private. Someone was listening.",
  "A car with no plates idled outside {name}'s apartment all night. By morning, it was gone — and so was {name}.",
  "{name} was found in the trunk of their own car, parked exactly where they'd left it.",
  "Somebody slipped something into {name}'s drink at the speakeasy. It wasn't a compliment.",
  "{name} owed the wrong people money, and interest rates in this town are lethal.",
  "The last text from {name} just said 'meet me at the pier.' They never showed up to send another.",
  "{name} was caught wearing a wire. The tailor never finished the job.",
  "A single candle burned in {name}'s window that night. By dawn, it had gone out for good.",
  "{name} tried to walk away from the family business. Nobody walks away.",
  "The bartender swears {name} left through the back door. Nobody's seen them use it since.",
  "{name} was found with a deck of cards scattered around them — someone folded their hand permanently.",
  "A note in {name}'s coat pocket simply read: 'You knew too much.'",
  "{name} met with a rival family to broker peace. It didn't take.",
  "Somebody rigged {name}'s elevator to stop between floors — permanently.",
  "{name} was the only one who knew where the bodies were buried. Now they're one of them.",
  "The family's tailor measured {name} for a suit they'd never wear.",
  "{name} bet against the house one too many times, and the house always collects.",
  "A single set of footprints led away from where {name} was last seen. Only one set.",
  "{name} was caught red-handed skimming the till, and the family doesn't do second chances.",
  "The last thing {name} heard was a car door slamming shut behind them.",
  "{name} tried to bluff their way out of a debt they couldn't pay.",
  "Someone left {name}'s watch on the boss's desk. {name} wasn't wearing it anymore.",
  "{name} vanished somewhere between the club and the parking garage.",
  "A single shot rang out near the old distillery, and {name} never called home again.",
  "{name} trusted the wrong lieutenant, and lieutenants talk when the price is right.",
  "The family found out {name} was working both sides of the street.",
  "{name}'s chair at the poker table stayed empty for the rest of the night — permanently.",
  "Somebody left the porch light off for {name}. They never made it up the steps.",
  "{name} made one deal too many with a rival crew, and the family doesn't forgive that.",
  "A phone rang three times in an empty office — right after {name} stopped answering.",
  "{name} thought they could disappear into the crowd. The family found them anyway."
];

const DEATH_STORIES_ES = [
  "Encontraron a {name} flotando en el puerto, con unos zapatos de cemento que definitivamente no estaban de moda.",
  "{name} atendió a alguien que tocó la puerta y nunca volvió a terminar la cena.",
  "Un sedán negro se detuvo junto al auto de {name}, y solo uno se fue manejando.",
  "Descubrieron que {name} desviaba dinero de los libros de la familia — el trabajo de contador es peligroso.",
  "Alguien dejó un mensaje para {name} dentro de un pescado envuelto en periódico. No era buena señal.",
  "{name} tuvo demasiadas reuniones en callejones oscuros y no salió caminando de la última.",
  "Lo último que se supo de {name} fue un disparo que resonó en la zona de los almacenes.",
  "{name} intentó traicionar a la banda equivocada y pagó el peaje más antiguo de la familia.",
  "Dejaron una sola rosa donde solía sentarse {name}. Nadie preguntó quién la envió.",
  "Vieron a {name} subirse a un auto que no era suyo, y nunca más lo volvieron a ver.",
  "El muelle estaba tranquilo esa noche — lo bastante tranquilo para ocultar lo que le pasó a {name}.",
  "{name} habló con el periodista equivocado, y la familia no tolera las bocas sueltas.",
  "Alguien manipuló los frenos de {name} en el viejo camino del puente.",
  "Encontraron a {name} desplomado en una mesa del fondo, con el café ya frío a su lado.",
  "El ejecutor de la familia le hizo una visita a {name}, y solo uno de los dos salió del cuarto.",
  "{name} intentó huir del pueblo con el dinero de la familia. La familia tiene buena memoria.",
  "Una sola bala, una calle silenciosa, y {name} nunca llegó a casa.",
  "Vieron a {name} discutiendo con un desconocido de abrigo largo. Ninguno volvió a aparecer — excepto uno.",
  "La caja fuerte estaba vacía, igual que la silla donde solía sentarse {name}.",
  "{name} hizo una llamada que debió mantenerse en privado. Alguien estaba escuchando.",
  "Un auto sin placas se quedó toda la noche frente al edificio de {name}. Al amanecer, había desaparecido — y {name} también.",
  "Encontraron a {name} en la cajuela de su propio auto, estacionado justo donde lo había dejado.",
  "Alguien le puso algo a la bebida de {name} en el bar clandestino. No era un cumplido.",
  "{name} le debía dinero a la gente equivocada, y en este pueblo los intereses se cobran caro.",
  "El último mensaje de {name} solo decía: 'nos vemos en el muelle'. Nunca llegó a mandar otro.",
  "Descubrieron que {name} llevaba un micrófono escondido. El sastre nunca terminó el traje.",
  "Esa noche ardía una sola vela en la ventana de {name}. Al amanecer, se había apagado para siempre.",
  "{name} intentó alejarse del negocio familiar. Nadie se aleja.",
  "El bartender jura que {name} salió por la puerta trasera. Nadie la ha vuelto a usar desde entonces.",
  "Encontraron a {name} rodeado de cartas de una baraja esparcidas — alguien retiró su mano para siempre.",
  "Una nota en el bolsillo del abrigo de {name} decía simplemente: 'Sabías demasiado'.",
  "{name} se reunió con una familia rival para negociar la paz. No funcionó.",
  "Alguien saboteó el elevador de {name} para que se detuviera entre pisos — para siempre.",
  "{name} era el único que sabía dónde estaban enterrados los cuerpos. Ahora es uno de ellos.",
  "El sastre de la familia le tomó las medidas a {name} para un traje que nunca usaría.",
  "{name} apostó contra la casa demasiadas veces, y la casa siempre cobra.",
  "Un solo rastro de huellas se alejaba del lugar donde vieron por última vez a {name}. Solo un rastro.",
  "Atraparon a {name} con las manos en la caja, y la familia no da segundas oportunidades.",
  "Lo último que escuchó {name} fue la puerta de un auto cerrándose detrás de él.",
  "{name} intentó salir con un farol de una deuda que no podía pagar.",
  "Alguien dejó el reloj de {name} sobre el escritorio del jefe. {name} ya no lo llevaba puesto.",
  "{name} desapareció en algún punto entre el club y el estacionamiento.",
  "Un solo disparo resonó cerca de la vieja destilería, y {name} nunca volvió a llamar a casa.",
  "{name} confió en el teniente equivocado, y los tenientes hablan cuando el precio es bueno.",
  "La familia descubrió que {name} trabajaba para los dos lados.",
  "La silla de {name} en la mesa de póker quedó vacía el resto de la noche — para siempre.",
  "Alguien dejó apagada la luz del porche para {name}. Nunca llegó a subir los escalones.",
  "{name} hizo un trato de más con una banda rival, y la familia no perdona eso.",
  "Un teléfono sonó tres veces en una oficina vacía — justo después de que {name} dejara de contestar.",
  "{name} pensó que podía perderse entre la multitud. La familia lo encontró de todas formas."
];

const DEATH_STORIES_FR = [
  "On a retrouvé {name} flottant dans le port, avec des chaussures en béton qui n'étaient clairement pas à la mode.",
  "{name} a répondu à un coup à la porte et n'est jamais revenu finir son dîner.",
  "Une berline noire s'est arrêtée à côté de la voiture de {name}, et une seule est repartie.",
  "{name} a été surpris en train de détourner de l'argent des comptes de la famille — le métier de comptable est dangereux.",
  "Quelqu'un a laissé un message pour {name} dans un poisson enveloppé de journal. Ce n'était pas bon signe.",
  "{name} a eu une réunion de trop dans des ruelles sombres et n'est pas ressorti de la dernière.",
  "La dernière chose qu'on a entendue de {name} fut un coup de feu résonnant dans le quartier des entrepôts.",
  "{name} a essayé de doubler la mauvaise équipe et a payé le plus vieux tribut de la famille.",
  "Une seule rose a été laissée là où {name} avait l'habitude de s'asseoir. Personne n'a demandé qui l'avait envoyée.",
  "{name} a été vu pour la dernière fois montant dans une voiture qui n'était pas la sienne, et jamais revu depuis.",
  "Les quais étaient silencieux cette nuit-là — assez silencieux pour cacher ce qui est arrivé à {name}.",
  "{name} a parlé au mauvais journaliste, et la famille ne tolère pas les langues qui fourchent.",
  "Quelqu'un a saboté les freins de {name} sur la vieille route du pont.",
  "On a retrouvé {name} affalé dans un box au fond, son café déjà froid à côté de lui.",
  "L'exécuteur de la famille a rendu visite à {name}, et un seul des deux est ressorti de la pièce.",
  "{name} a essayé de quitter la ville avec l'argent de la famille. La famille a une longue mémoire.",
  "Une seule balle, une rue silencieuse, et {name} n'est jamais rentré chez lui.",
  "{name} a été vu se disputant avec un inconnu en long manteau. Aucun des deux n'a été revu — sauf un.",
  "Le coffre était vide, tout comme la chaise où {name} avait l'habitude de s'asseoir.",
  "{name} a passé un appel qui aurait dû rester privé. Quelqu'un écoutait.",
  "Une voiture sans plaques a tourné au ralenti devant l'appartement de {name} toute la nuit. Au matin, elle avait disparu — {name} aussi.",
  "On a retrouvé {name} dans le coffre de sa propre voiture, garée exactement là où il l'avait laissée.",
  "Quelqu'un a mis quelque chose dans la boisson de {name} au bar clandestin. Ce n'était pas un compliment.",
  "{name} devait de l'argent aux mauvaises personnes, et les taux d'intérêt sont mortels dans cette ville.",
  "Le dernier texto de {name} disait juste 'retrouve-moi sur la jetée.' Il n'a jamais eu l'occasion d'en envoyer un autre.",
  "{name} a été surpris en train de porter un micro. Le tailleur n'a jamais fini le costume.",
  "Une seule bougie brûlait à la fenêtre de {name} cette nuit-là. À l'aube, elle s'était éteinte pour de bon.",
  "{name} a essayé de quitter les affaires de la famille. Personne ne part.",
  "Le barman jure que {name} est sorti par la porte de derrière. Personne ne l'a vue utilisée depuis.",
  "On a retrouvé {name} entouré d'un jeu de cartes éparpillées — quelqu'un a couché sa main pour de bon.",
  "Un mot dans la poche de {name} disait simplement : 'Tu en savais trop.'",
  "{name} a rencontré une famille rivale pour négocier la paix. Ça n'a pas tenu.",
  "Quelqu'un a truqué l'ascenseur de {name} pour qu'il s'arrête entre deux étages — définitivement.",
  "{name} était le seul à savoir où étaient enterrés les corps. Maintenant il en fait partie.",
  "Le tailleur de la famille a pris les mesures de {name} pour un costume qu'il ne porterait jamais.",
  "{name} a parié contre la maison une fois de trop, et la maison encaisse toujours.",
  "Une seule série d'empreintes s'éloignait de l'endroit où {name} a été vu pour la dernière fois. Une seule.",
  "{name} a été pris la main dans le sac en train de détourner la caisse, et la famille ne donne pas de deuxième chance.",
  "La dernière chose que {name} a entendue fut une portière de voiture claquer derrière lui.",
  "{name} a essayé de bluffer pour sortir d'une dette qu'il ne pouvait pas payer.",
  "Quelqu'un a laissé la montre de {name} sur le bureau du patron. {name} ne la portait plus.",
  "{name} a disparu quelque part entre le club et le parking.",
  "Un seul coup de feu a résonné près de la vieille distillerie, et {name} n'a plus jamais appelé chez lui.",
  "{name} a fait confiance au mauvais lieutenant, et les lieutenants parlent quand le prix est bon.",
  "La famille a découvert que {name} jouait sur les deux tableaux.",
  "La chaise de {name} à la table de poker est restée vide pour le reste de la soirée — définitivement.",
  "Quelqu'un a laissé la lumière du porche éteinte pour {name}. Il n'a jamais fini de monter les marches.",
  "{name} a fait un marché de trop avec une équipe rivale, et la famille ne pardonne pas ça.",
  "Un téléphone a sonné trois fois dans un bureau vide — juste après que {name} ait arrêté de répondre.",
  "{name} pensait pouvoir disparaître dans la foule. La famille l'a retrouvé quand même.",
];

const DEATH_STORIES_PT_BR = [
  "Encontraram {name} boiando no porto, usando sapatos de cimento que definitivamente não estavam na moda.",
  "{name} atendeu uma batida na porta e nunca mais voltou para terminar o jantar.",
  "Um sedã preto parou ao lado do carro de {name}, e só um saiu dirigindo.",
  "{name} foi pego desviando dinheiro dos livros da família — o trabalho de contador é perigoso.",
  "Alguém deixou uma mensagem para {name} dentro de um peixe embrulhado em jornal. Não era um bom sinal.",
  "{name} teve reuniões demais em becos escuros e não saiu andando da última.",
  "A última coisa que se ouviu de {name} foi um tiro ecoando pelo distrito dos armazéns.",
  "{name} tentou trair a equipe errada e pagou o pedágio mais antigo da família.",
  "Uma única rosa foi deixada onde {name} costumava se sentar. Ninguém perguntou quem a mandou.",
  "{name} foi visto pela última vez entrando em um carro que não era dele, e nunca mais foi visto.",
  "As docas estavam quietas naquela noite — quietas o suficiente para esconder o que aconteceu com {name}.",
  "{name} falou com o repórter errado, e a família não tolera bocas soltas.",
  "Alguém mexeu nos freios de {name} na velha estrada da ponte.",
  "Encontraram {name} desmaiado em uma cabine no fundo, o café já frio ao lado.",
  "O executor da família fez uma visita a {name}, e só um dos dois saiu da sala.",
  "{name} tentou fugir da cidade com o dinheiro da família. A família tem memória longa.",
  "Uma única bala, uma rua silenciosa, e {name} nunca chegou em casa.",
  "{name} foi visto discutindo com um estranho de casaco longo. Nenhum dos dois foi visto de novo — exceto um.",
  "O cofre estava vazio, assim como a cadeira onde {name} costumava se sentar.",
  "{name} fez uma ligação que deveria ter ficado privada. Alguém estava ouvindo.",
  "Um carro sem placas ficou parado em frente ao prédio de {name} a noite toda. De manhã, tinha sumido — e {name} também.",
  "Encontraram {name} no porta-malas do próprio carro, estacionado exatamente onde ele o tinha deixado.",
  "Alguém colocou algo na bebida de {name} no bar clandestino. Não era um elogio.",
  "{name} devia dinheiro às pessoas erradas, e as taxas de juros nesta cidade são letais.",
  "A última mensagem de {name} só dizia 'me encontre no píer.' Ele nunca chegou a mandar outra.",
  "{name} foi pego usando um microfone escondido. O alfaiate nunca terminou o serviço.",
  "Uma única vela queimou na janela de {name} naquela noite. Ao amanhecer, tinha se apagado para sempre.",
  "{name} tentou se afastar do negócio da família. Ninguém se afasta.",
  "O barman jura que {name} saiu pela porta dos fundos. Ninguém a viu usada desde então.",
  "Encontraram {name} com um baralho espalhado ao redor — alguém desistiu da mão dele permanentemente.",
  "Um bilhete no bolso do casaco de {name} dizia simplesmente: 'Você sabia demais.'",
  "{name} se encontrou com uma família rival para negociar a paz. Não deu certo.",
  "Alguém sabotou o elevador de {name} para parar entre andares — permanentemente.",
  "{name} era o único que sabia onde os corpos estavam enterrados. Agora é um deles.",
  "O alfaiate da família tirou as medidas de {name} para um terno que ele nunca usaria.",
  "{name} apostou contra a casa uma vez a mais, e a casa sempre cobra.",
  "Um único rastro de pegadas se afastava de onde {name} foi visto pela última vez. Só um rastro.",
  "{name} foi pego com a mão na massa desviando o caixa, e a família não dá segundas chances.",
  "A última coisa que {name} ouviu foi a porta de um carro batendo atrás dele.",
  "{name} tentou blefar para escapar de uma dívida que não podia pagar.",
  "Alguém deixou o relógio de {name} na mesa do chefe. {name} não estava mais usando.",
  "{name} desapareceu em algum lugar entre o clube e o estacionamento.",
  "Um único tiro ecoou perto da velha destilaria, e {name} nunca mais ligou para casa.",
  "{name} confiou no tenente errado, e tenentes falam quando o preço é bom.",
  "A família descobriu que {name} trabalhava para os dois lados.",
  "A cadeira de {name} na mesa de pôquer ficou vazia pelo resto da noite — permanentemente.",
  "Alguém deixou a luz da varanda apagada para {name}. Ele nunca chegou a subir os degraus.",
  "{name} fez um acordo a mais com uma equipe rival, e a família não perdoa isso.",
  "Um telefone tocou três vezes em um escritório vazio — logo depois que {name} parou de atender.",
  "{name} achou que podia desaparecer na multidão. A família o encontrou mesmo assim.",
];

const DEATH_STORIES_ZH_CN = [
  "有人发现 {name} 漂浮在港口，脚上穿着一双绝对不时髦的水泥鞋。",
  "{name} 应了一声敲门，就再也没回来吃完晚饭。",
  "一辆黑色轿车停在 {name} 的车旁，最后只开走了一辆。",
  "{name} 被抓到在家族账本上做假账——会计这行挺危险的。",
  "有人给 {name} 留了一条藏在报纸包着的鱼里的口信。这不是什么好兆头。",
  "{name} 在黑暗小巷里开了太多次会，最后一次没能走出来。",
  "最后一次听到 {name} 的消息，是仓库区传来的一声枪响。",
  "{name} 想背叛错误的团伙，付出了家族最古老的代价。",
  "有人在 {name} 常坐的位置留下一朵玫瑰。没人问是谁送的。",
  "有人最后一次看到 {name} 上了一辆不是他自己的车，之后再也没出现过。",
  "那天晚上码头很安静——安静得足以掩盖 {name} 遭遇的事。",
  "{name} 跟不该说话的记者说了话，家族容不下大嘴巴。",
  "有人在老桥路上动了 {name} 车子的刹车。",
  "有人发现 {name} 瘫倒在后排卡座里，旁边的咖啡已经凉了。",
  "家族的打手拜访了 {name}，最后只有一个人走出了那间屋子。",
  "{name} 想带着家族的钱跑路。家族的记性很长。",
  "一声枪响，一条安静的街道，{name} 再也没能回家。",
  "有人看到 {name} 和一个穿长大衣的陌生人争执。两人都再没出现过——除了一个。",
  "保险箱空了，{name} 常坐的椅子也空了。",
  "{name} 打了一个本该保密的电话。有人在监听。",
  "一辆没牌照的车在 {name} 的公寓外停了一整夜。天亮时，车不见了——{name} 也不见了。",
  "有人发现 {name} 在自己车的后备箱里，车就停在他停车的地方。",
  "有人在地下酒吧给 {name} 的酒里下了点东西。那可不是什么好意。",
  "{name} 欠了不该欠的人钱，这镇上的利息可是要命的。",
  "{name} 最后一条短信只写着'在码头见我'。他再也没机会发下一条了。",
  "{name} 被抓到身上戴着窃听器。裁缝再也没能做完那套西装。",
  "那天晚上 {name} 窗前点着一支蜡烛。天亮时，它永远熄灭了。",
  "{name} 想退出家族生意。没有人能真正退出。",
  "酒保发誓说 {name} 从后门出去了。从那以后再没人见谁用过那扇门。",
  "有人发现 {name} 周围散落着一副扑克牌——有人替他永远弃了牌。",
  "{name} 外套口袋里的一张字条只写着：'你知道得太多了。'",
  "{name} 和一个敌对家族见面商谈和平。没能谈成。",
  "有人动了手脚，让 {name} 的电梯永远停在楼层之间。",
  "{name} 是唯一知道尸体埋在哪里的人。现在他也成了其中之一。",
  "家族的裁缝给 {name} 量了尺寸，做一套他永远穿不上的西装。",
  "{name} 跟庄家对赌了太多次，而庄家永远赢钱。",
  "从 {name} 最后出现的地方，只延伸出一串脚印。只有一串。",
  "{name} 被当场抓到在挪用公款，家族不给第二次机会。",
  "{name} 听到的最后一声，是身后车门砰地关上。",
  "{name} 想虚张声势，逃脱一笔还不起的债。",
  "有人把 {name} 的手表放在了老大的桌上。{name} 已经不戴了。",
  "{name} 在夜店和停车场之间的某处消失了。",
  "旧酒厂附近响起一声枪响，{name} 再也没有打电话回家。",
  "{name} 信错了副手，而副手在价钱合适时什么都会说。",
  "家族发现 {name} 在脚踏两条船。",
  "{name} 在扑克桌上的位子，剩下的整晚都空着——永远地空着。",
  "有人为 {name} 关掉了门廊的灯。他再也没能走上那几级台阶。",
  "{name} 和敌对团伙多做了一笔交易，家族对此绝不原谅。",
  "一部电话在空荡的办公室里响了三次——就在 {name} 不再接听之后。",
  "{name} 以为自己能消失在人群中。家族还是找到了他。",
];

const DEATH_STORIES_ZH_TW = [
  "有人發現 {name} 漂浮在港口，腳上穿著一雙絕對不時髦的水泥鞋。",
  "{name} 應了一聲敲門，就再也沒回來吃完晚飯。",
  "一輛黑色轎車停在 {name} 的車旁，最後只開走了一輛。",
  "{name} 被抓到在家族帳本上做假帳——會計這行挺危險的。",
  "有人給 {name} 留了一條藏在報紙包著的魚裡的口信。這不是什麼好兆頭。",
  "{name} 在黑暗小巷裡開了太多次會，最後一次沒能走出來。",
  "最後一次聽到 {name} 的消息，是倉庫區傳來的一聲槍響。",
  "{name} 想背叛錯誤的團夥，付出了家族最古老的代價。",
  "有人在 {name} 常坐的位置留下一朵玫瑰。沒人問是誰送的。",
  "有人最後一次看到 {name} 上了一輛不是他自己的車，之後再也沒出現過。",
  "那天晚上碼頭很安靜——安靜得足以掩蓋 {name} 遭遇的事。",
  "{name} 跟不該說話的記者說了話，家族容不下大嘴巴。",
  "有人在老橋路上動了 {name} 車子的煞車。",
  "有人發現 {name} 癱倒在後排卡座裡，旁邊的咖啡已經涼了。",
  "家族的打手拜訪了 {name}，最後只有一個人走出了那間屋子。",
  "{name} 想帶著家族的錢跑路。家族的記性很長。",
  "一聲槍響，一條安靜的街道，{name} 再也沒能回家。",
  "有人看到 {name} 和一個穿長大衣的陌生人爭執。兩人都再沒出現過——除了一個。",
  "保險箱空了，{name} 常坐的椅子也空了。",
  "{name} 打了一個本該保密的電話。有人在監聽。",
  "一輛沒牌照的車在 {name} 的公寓外停了一整夜。天亮時，車不見了——{name} 也不見了。",
  "有人發現 {name} 在自己車的後車廂裡，車就停在他停車的地方。",
  "有人在地下酒吧給 {name} 的酒裡下了點東西。那可不是什麼好意。",
  "{name} 欠了不該欠的人錢，這鎮上的利息可是要命的。",
  "{name} 最後一條簡訊只寫著「在碼頭見我」。他再也沒機會發下一條了。",
  "{name} 被抓到身上戴著竊聽器。裁縫再也沒能做完那套西裝。",
  "那天晚上 {name} 窗前點著一支蠟燭。天亮時，它永遠熄滅了。",
  "{name} 想退出家族生意。沒有人能真正退出。",
  "酒保發誓說 {name} 從後門出去了。從那以後再沒人見誰用過那扇門。",
  "有人發現 {name} 周圍散落著一副撲克牌——有人替他永遠棄了牌。",
  "{name} 外套口袋裡的一張字條只寫著：「你知道得太多了。」",
  "{name} 和一個敵對家族見面商談和平。沒能談成。",
  "有人動了手腳，讓 {name} 的電梯永遠停在樓層之間。",
  "{name} 是唯一知道屍體埋在哪裡的人。現在他也成了其中之一。",
  "家族的裁縫給 {name} 量了尺寸，做一套他永遠穿不上的西裝。",
  "{name} 跟莊家對賭了太多次，而莊家永遠贏錢。",
  "從 {name} 最後出現的地方，只延伸出一串腳印。只有一串。",
  "{name} 被當場抓到在挪用公款，家族不給第二次機會。",
  "{name} 聽到的最後一聲，是身後車門砰地關上。",
  "{name} 想虛張聲勢，逃脫一筆還不起的債。",
  "有人把 {name} 的手錶放在了老大的桌上。{name} 已經不戴了。",
  "{name} 在夜店和停車場之間的某處消失了。",
  "舊酒廠附近響起一聲槍響，{name} 再也沒有打電話回家。",
  "{name} 信錯了副手，而副手在價錢合適時什麼都會說。",
  "家族發現 {name} 在腳踏兩條船。",
  "{name} 在撲克桌上的位子，剩下的整晚都空著——永遠地空著。",
  "有人為 {name} 關掉了門廊的燈。他再也沒能走上那幾級台階。",
  "{name} 和敵對團夥多做了一筆交易，家族對此絕不原諒。",
  "一部電話在空蕩的辦公室裡響了三次——就在 {name} 不再接聽之後。",
  "{name} 以為自己能消失在人群中。家族還是找到了他。",
];

// Short "doctor saved someone" stories, appended to the doctor-saved chat line.
// Deliberately anonymous (no player name): the existing message never says who
// was targeted or saved, and naming them would leak that.
const SAVE_STORIES: Record<string, string[]> = {
  en: [
    "The doctor arrived just as the final shot rang out and patched the wound before the street went quiet.",
    "A trench-coated gunman slipped away into the dark while the doctor kept a steady hand on the pulse.",
    "The target woke up in the clinic with a headache, a bandage, and a very confusing story.",
    "The poison was in the glass, but the antidote was already in the doctor's bag.",
    "The doctor spotted the black sedan idling outside and kept watch all night.",
    "Stitches, strong coffee and a lot of luck. The night shift paid off.",
    "The doctor's house call was perfectly timed, and the hitman went home empty-handed.",
    "A bullet was fired, a miracle was performed, and nobody will be sleeping soundly tonight.",
  ],
  es: [
    "El médico llegó justo cuando sonó el último disparo y cerró la herida antes de que la calle quedara en silencio.",
    "Un pistolero con gabardina se esfumó en la oscuridad mientras el médico mantenía firme el pulso.",
    "La víctima despertó en la clínica con dolor de cabeza, un vendaje y una historia muy confusa.",
    "El veneno estaba en la copa, pero el antídoto ya estaba en el maletín del médico.",
    "El médico vio el sedán negro estacionado afuera y montó guardia toda la noche.",
    "Puntos de sutura, café fuerte y muchísima suerte: el turno de noche valió la pena.",
    "La visita a domicilio del médico fue perfectamente puntual y el sicario se fue con las manos vacías.",
    "Se disparó una bala, se obró un milagro y esta noche nadie dormirá tranquilo.",
  ],
  fr: [
    "Le médecin est arrivé juste au moment du dernier coup de feu et a refermé la blessure avant que la rue ne retombe dans le silence.",
    "Un tireur en trench-coat s'est évanoui dans l'obscurité pendant que le médecin gardait la main ferme sur le pouls.",
    "La cible s'est réveillée à la clinique avec un mal de tête, un pansement et une histoire bien confuse.",
    "Le poison était dans le verre, mais l'antidote était déjà dans la sacoche du médecin.",
    "Le médecin a repéré la berline noire garée dehors et a monté la garde toute la nuit.",
    "Des points de suture, du café fort et beaucoup de chance : la garde de nuit a payé.",
    "La visite à domicile du médecin tombait parfaitement bien, et le tueur est reparti bredouille.",
    "Une balle a été tirée, un miracle a eu lieu, et personne ne dormira tranquille ce soir.",
  ],
  "pt-BR": [
    "O médico chegou assim que o último tiro soou e fechou o ferimento antes de a rua voltar ao silêncio.",
    "Um atirador de sobretudo sumiu na escuridão enquanto o médico mantinha a mão firme no pulso.",
    "O alvo acordou na clínica com dor de cabeça, um curativo e uma história muito confusa.",
    "O veneno estava no copo, mas o antídoto já estava na maleta do médico.",
    "O médico viu o sedã preto parado lá fora e ficou de vigia a noite inteira.",
    "Pontos, café forte e muita sorte: o plantão da noite valeu a pena.",
    "A visita do médico foi perfeitamente cronometrada, e o assassino foi embora de mãos vazias.",
    "Uma bala foi disparada, um milagre foi realizado e ninguém vai dormir tranquilo esta noite.",
  ],
  "zh-CN": [
    "最后一声枪响时医生刚好赶到，在街道恢复寂静之前就处理好了伤口。",
    "一个穿风衣的枪手消失在黑暗中，而医生始终稳稳地按着脉搏。",
    "目标在诊所里醒来，头疼、缠着绷带，还带着一段云里雾里的经历。",
    "毒药就在杯子里，但解药早已放在医生的药箱中。",
    "医生发现了停在外面的黑色轿车，守了整整一夜。",
    "缝合、浓咖啡，再加上好运气——这个夜班没有白熬。",
    "医生的出诊时间分秒不差，杀手只能空手而归。",
    "子弹射出，奇迹发生，今晚没有人能安心入睡。",
  ],
  "zh-TW": [
    "最後一聲槍響時醫生剛好趕到，在街道恢復寂靜之前就處理好了傷口。",
    "一個穿風衣的槍手消失在黑暗中，而醫生始終穩穩地按著脈搏。",
    "目標在診所裡醒來，頭痛、纏著繃帶，還帶著一段雲裡霧裡的經歷。",
    "毒藥就在杯子裡，但解藥早已放在醫生的藥箱中。",
    "醫生發現了停在外面的黑色轎車，守了整整一夜。",
    "縫合、濃咖啡，再加上好運氣——這個夜班沒有白熬。",
    "醫生的出診時間分秒不差，殺手只能空手而歸。",
    "子彈射出，奇蹟發生，今晚沒有人能安心入睡。",
  ],
};
function doctorSavedMessage(lang: string): string {
  const l = normalizeLang(lang);
  const pool = SAVE_STORIES[l] || SAVE_STORIES.en;
  const story = pool[Math.floor(Math.random() * pool.length)];
  const sep = l === "zh-CN" || l === "zh-TW" ? "" : " ";
  return `${sysMsg("mafiaFailedDoctorSaved", l)}${sep}${story}${sep}`;
}

function getRandomDeathStory(name: string, lang: string = "en") {
  const DEATH_STORY_POOLS: Record<string, string[]> = { en: DEATH_STORIES, es: DEATH_STORIES_ES, fr: DEATH_STORIES_FR, "pt-BR": DEATH_STORIES_PT_BR, "zh-CN": DEATH_STORIES_ZH_CN, "zh-TW": DEATH_STORIES_ZH_TW };
  const pool = DEATH_STORY_POOLS[normalizeLang(lang)];
  const story = pool[Math.floor(Math.random() * pool.length)];
  return story.replace("{name}", name);
}

// Death stories are picked once on the server and sent to every client, so the
// chat line and the elimination overlay always tell the same story. Cleared
// at the start of each game (see beginGame).
const deathStoriesByRoom = new Map<number, Map<number, string>>();
function recordDeathStory(roomId: number, playerId: number, story: string) {
  if (!deathStoriesByRoom.has(roomId)) deathStoriesByRoom.set(roomId, new Map());
  deathStoriesByRoom.get(roomId)!.set(playerId, story);
}

const phaseTimers = new Map<number, NodeJS.Timeout>();
// Bot-only showcase games (Quick Match Spectate) are created fully set up
// but WITHOUT a running clock, and wait here until the first spectator
// connects. Otherwise they ran their whole game in the background and a
// spectator arrived to a game that was already in discussion or about to end.
// Once someone connects, the clock starts after the spectator intro (about
// 5s, SEED_INTRO_MS) so the intro never eats into the first role's time.
// In-memory on purpose: a restart wipes every clock anyway, and the boot
// cleanup ends those rooms (see endOrphanedRooms).
const seedHeldRooms = new Set<number>();
const SEED_INTRO_MS = 5500; // spectator intro is 5s in Room.tsx, plus a little slack
// Bug fix: the first-time tutorial overlay (client-side) only ever froze
// the CLIENT's displayed countdown — the real server-side phase deadline
// kept advancing underneath it regardless, so a brand-new player could
// finish clicking through the walkthrough and find the game had already
// moved past turn 1's mafia (and possibly later) phases entirely, without
// ever having seen them. This gate holds turn 1's actual clock (separate
// from the 5s role-reveal window, which is unaffected) until every real
// (non-bot, non-spectator) active player has signaled `tutorial_ready` —
// sent immediately by clients who won't show the tutorial at all, and on
// close by ones who do — or until TURN_ONE_MAX_WAIT_MS elapses, whichever
// comes first, so one abandoned tab can't stall the room forever.
const TURN_ONE_MAX_WAIT_MS = 45000;
const turnOneReadyGates = new Map<number, { pending: Set<number>; resolved: boolean; resolve: () => void }>();
const PHASE_DURATION = 15000;
// Must match the setTimeout duration of the role-reveal overlay in client/src/pages/Room.tsx
const ROLE_REVEAL_MS = 5000;
// Must match the setTimeout duration of the elimination overlay in client/src/pages/Room.tsx
const ELIMINATION_REVEAL_MS = 5000;
const BOT_NAMES = ["Bot_Alpha", "Bot_Beta", "Bot_Gamma", "Bot_Delta", "Bot_Epsilon", "Bot_Zeta", "Bot_Eta", "Bot_Theta"];

const BOT_AVATARS = ["🤖", "👾", "👻", "🧟", "🧛", "👽", "🦊", "🐻"];

const MAX_BOTS_PER_ROOM = 5;
const MAX_SPECIAL_ROLES = 10;
// Target total seats for an auto-filled room (Quick Match's auto-created
// room, or any room using fillWithBots to top itself up). 6 matches the
// minimum active-player floor tryStartGame already enforces before it will
// actually begin a game — so a bot-filled room reaches exactly the size it
// needs to start, no more. (This used to be 9, matching a since-removed
// fixed 9-role Quick Match composition — see generateQuickMatchRoleMix
// below for the varied composition that replaced it.)
const AUTO_FILL_TARGET_SIZE = 6;
// Feature: Pre-game ready-up lobby. Once every connected human has hit
// Ready, this is how long they wait (in case someone wants to un-ready)
// before bots fill the rest of the room and the game begins.
const READY_GRACE_PERIOD_MS = 15000;
// "Play Again" is meant to be a rematch with the same group, not a fresh
// public game — if fewer than this many real (non-bot) players from the
// finished match are still connected, we don't attempt it.
//
// Bug fix: this was 2, which made Play Again permanently unusable for the
// most common way this game gets played — a single real player plus bots
// (Quick Match, or anyone who just wants to play solo). A solo host has
// exactly 1 real connected player by definition, so every one of their
// rematch attempts hit "Not enough of your original group is still here to
// rematch" — a real, working feature that was actually just gated off from
// its main audience. Bots get refilled the same way a fresh room does, so
// requiring more than the host themselves doesn't protect anything real.
const MIN_REMATCH_PLAYERS = 1;

const QUICK_MATCH_SPECIAL_ROLE_POOL = ["detective", "doctor", "bodyguard", "vigilante", "mayor", "jester"] as const;

// Feature: varied Quick Match role mixes. Every auto-created Quick Match
// room used to have the exact same fixed composition (2 mafia + one of
// every other role, 9 total) — every auto-generated game felt identical,
// and the room browser always showed the same wall of roles. Every game
// still needs at least 1 mafia and 1 civilian; beyond that, pick 1-2 of
// the 6 non-mafia special roles at random so different auto-created rooms
// actually play differently (one might pair mafia with a Jester, another
// with a Doctor and a Bodyguard) instead of always including all six.
function generateQuickMatchRoleMix(): Record<string, number> {
  const numSpecials = 1 + Math.floor(Math.random() * 2); // 1 or 2
  const pool = [...QUICK_MATCH_SPECIAL_ROLE_POOL];
  const chosen: string[] = [];
  for (let i = 0; i < numSpecials && pool.length > 0; i++) {
    const idx = Math.floor(Math.random() * pool.length);
    chosen.push(pool.splice(idx, 1)[0]);
  }
  const mafiaCount = 1;
  const civilianCount = Math.max(1, AUTO_FILL_TARGET_SIZE - mafiaCount - chosen.length);
  const counts: Record<string, number> = {
    mafiaCount, civilianCount,
    detectiveCount: 0, doctorCount: 0, bodyguardCount: 0, vigilanteCount: 0, mayorCount: 0, jesterCount: 0,
  };
  for (const role of chosen) counts[`${role}Count`] = 1;
  return counts;
}

async function fillWithBots(roomId: number, storage: any): Promise<{ added: number; cappedAtMax: boolean }> {
  const players = await storage.getPlayersInRoom(roomId);
  const existingBots = players.filter((p: Player) => p.isBot).length;
  if (players.length >= AUTO_FILL_TARGET_SIZE || existingBots >= MAX_BOTS_PER_ROOM) {
    return { added: 0, cappedAtMax: existingBots >= MAX_BOTS_PER_ROOM };
  }

  const botsWantedForMin = AUTO_FILL_TARGET_SIZE - players.length;
  const botsRoomForMore = MAX_BOTS_PER_ROOM - existingBots;
  const botsNeeded = Math.min(botsWantedForMin, botsRoomForMore);
  for (let i = 0; i < botsNeeded; i++) {
    await storage.createPlayer({
      roomId,
      name: BOT_NAMES[i % BOT_NAMES.length] + "_" + Math.floor(Math.random() * 1000),
      avatar: BOT_AVATARS[Math.floor(Math.random() * BOT_AVATARS.length)],
      avatarConfig: {},
      role: null,
      isAlive: true,
      isHost: false,
      sessionId: "bot-" + randomUUID(),
      isSpectator: false,
      isBot: true,
      wins: 0,
      gamesPlayed: 0,
      achievements: [],
      gameHistory: []
    });
  }
  return { added: botsNeeded, cappedAtMax: botsNeeded < botsWantedForMin };
}

// Feature: Pre-game ready-up lobby. Extracted from the old inline
// WS_EVENTS.START_GAME handler so both a host-initiated start and an
// automatic ready-up/grace-period start (see tryStartGame below) share the
// exact same role-assignment + first-night setup path.
async function beginGame(roomId: number, wss: WebSocketServer, storage: any, roomClients: Map<number, Set<string>>, clients: Map<string, WebSocket>, gameActions: Map<number, any>, holdClock: boolean = false) {
  const room = await storage.getRoom(roomId);
  if (!room || room.status !== 'lobby') return;

  const players = await storage.getPlayersInRoom(roomId);
  // Deliberate spectators (see JoinRoomRequest.asSpectator) can now sit in
  // the lobby before a game starts, which previously wasn't possible — a
  // spectator must never receive a real role or be treated as a player.
  const activePlayers = players.filter((p: Player) => !p.isSpectator);
  const updatedPlayers = assignRoles(activePlayers, room.settings);
  for (const p of updatedPlayers) {
    await storage.updatePlayer(p.id, { role: p.role });
  }

  const revealDelayMs = ROLE_REVEAL_MS;
  const firstNightPlayers = await storage.getPlayersInRoom(roomId);
  const firstPhase = getFirstNightPhase(firstNightPlayers);
  await storage.updateRoom(roomId, { status: 'night', phase: firstPhase, turn: 1, lastUpdated: new Date(Date.now() + revealDelayMs) });
  gameActions.set(roomId, {
    votes: new Map(),
    mafiaKills: new Map(),
    doctorSaves: new Map(),
    detectiveChecks: new Map(),
    guards: new Map(),
    shots: new Map()
  });
  gameHistory.set(roomId, []);
  deathStoriesByRoom.set(roomId, new Map());
  const bulletsMap = new Map<number, number>();
  for (const p of firstNightPlayers) {
    if (p.role === 'vigilante') bulletsMap.set(p.id, 2);
  }
  vigilanteBullets.set(roomId, bulletsMap);
  mayorRevealed.set(roomId, new Set());
  crowdFavoriteVotes.set(roomId, new Map());

  // See turnOneReadyGates above for why this doesn't just start the phase
  // timer immediately the way every later phase transition does. Real
  // players still see their role-reveal overlay and (if it's their first
  // time) the tutorial exactly as before — this only holds turn 1's actual
  // countdown/bot-action clock until they're done with both.
  const realActiveIds = new Set(firstNightPlayers.filter((p: Player) => !p.isBot && !p.isSpectator).map((p: Player) => p.id));
  if (realActiveIds.size === 0) {
    // holdClock: a bot-only showcase game waits for its first spectator
    // (see seedHeldRooms) instead of starting its clock on its own.
    if (!holdClock) {
      setTimeout(() => { void beginTurnOnePhaseClock(roomId, wss, storage, roomClients, clients, gameActions, firstPhase); }, revealDelayMs);
    }
  } else {
    const gate: { pending: Set<number>; resolved: boolean; resolve: () => void } = {
      pending: realActiveIds,
      resolved: false,
      resolve: () => {},
    };
    gate.resolve = () => {
      if (gate.resolved) return;
      gate.resolved = true;
      turnOneReadyGates.delete(roomId);
      void beginTurnOnePhaseClock(roomId, wss, storage, roomClients, clients, gameActions, firstPhase);
    };
    turnOneReadyGates.set(roomId, gate);
    setTimeout(gate.resolve, TURN_ONE_MAX_WAIT_MS);
  }
  broadcastState(roomId);
}

// Actually starts turn 1's real phase clock (timer + bot actions) once every
// real active player has signaled tutorial_ready, or the max wait elapsed —
// see turnOneReadyGates above. Always gives the phase its full configured
// duration starting from right now, rather than counting down time already
// spent behind the role-reveal/tutorial overlay.
async function beginTurnOnePhaseClock(roomId: number, wss: WebSocketServer, storage: any, roomClients: Map<number, Set<string>>, clients: Map<string, WebSocket>, gameActions: Map<number, any>, firstPhase: string) {
  const room = await storage.getRoom(roomId);
  if (!room || room.status !== 'night' || room.turn !== 1 || room.phase !== firstPhase) return;
  const startSettings = room.settings as any;
  const duration = getNightPhaseDuration(firstPhase, startSettings);
  await storage.updateRoom(roomId, { lastUpdated: new Date() });
  const timer = setTimeout(() => advancePhase(roomId, wss, storage, roomClients, clients, gameActions), duration);
  phaseTimers.set(roomId, timer);
  void scheduleBotQuickActions(roomId, wss, storage, roomClients, clients, gameActions);
  broadcastState(roomId);
}

// Feature: Pre-game ready-up lobby. Fires when the grace-period timer
// expires OR the host clicks "Start Now". Guarded by `startingRooms` so the
// two triggers racing each other (grace timer firing the instant Start Now
// is clicked) can never both run — the second caller sees the room already
// claimed and returns immediately. Also re-checks room.status === 'lobby'
// after clearing the timer as a belt-and-suspenders guard against a
// double-start, standing in for a conditional
// `UPDATE rooms SET status='ACTIVE' WHERE id=$1 AND status='LOBBY'` if the
// storage layer is ever swapped for one that supports it directly.
async function tryStartGame(roomId: number, wss: WebSocketServer, storage: any, roomClients: Map<number, Set<string>>, clients: Map<string, WebSocket>, gameActions: Map<number, any>) {
  if (startingRooms.has(roomId)) return;
  startingRooms.add(roomId);
  try {
    clearReadyTimer(roomId);

    const room = await storage.getRoom(roomId);
    if (!room || room.status !== 'lobby') return;

    // Fill remaining seats with bots (existing instant-bot-fill logic,
    // reused as the fallback here) up to the room's minimum, then begin.
    await fillWithBots(roomId, storage);
    const players = await storage.getPlayersInRoom(roomId);
    const activePlayerCount = players.filter((p: Player) => !p.isSpectator).length;
    if (activePlayerCount < 6) {
      // Still short even after topping up with bots (e.g. bot cap hit with
      // very few humans) — stay in the lobby rather than starting broken.
      broadcastState(roomId);
      return;
    }
    await beginGame(roomId, wss, storage, roomClients, clients, gameActions);
  } finally {
    startingRooms.delete(roomId);
  }
}

// Tracks each bot's last message so they never repeat themselves back-to-back
const botLastMessage = new Map<number, string>();

// Pulls a short, natural-looking snippet of the player's own words so the bot
// can quote it back — this is what actually sells "the bot is listening",
// far more than picking the right category ever does on its own.
function extractSnippet(original: string): string {
  let s = original.trim().replace(/\s+/g, " ");
  if (s.length > 45) {
    const words = s.split(" ").slice(0, 7);
    s = words.join(" ");
  }
  s = s.replace(/[.?!,]+$/, "");
  return s;
}

const ECHO_PREFIXES_EN = [
  '"{snippet}"? Interesting take.',
  'You said "{snippet}" — noted.',
  'Wait, "{snippet}"? Let\'s unpack that.',
  'Hold on — "{snippet}" is a bold thing to say right now.',
  'So your take is "{snippet}"? Okay.',
];

const ECHO_PREFIXES_ES = [
  '¿"{snippet}"? Interesante.',
  'Dijiste "{snippet}" — anotado.',
  'Espera, ¿"{snippet}"? Analicemos eso.',
  'Un momento — "{snippet}" es algo arriesgado de decir ahora mismo.',
  '¿Entonces tu idea es "{snippet}"? Está bien.',
];

const ECHO_PREFIXES_FR = [
  "\"{snippet}\" ? Intéressant comme point de vue.",
  "Tu as dit \"{snippet}\" — noté.",
  "Attends, \"{snippet}\" ? Décortiquons ça.",
  "Minute — \"{snippet}\" c'est osé à dire là maintenant.",
  "Donc ton avis c'est \"{snippet}\" ? Ok.",
];

const ECHO_PREFIXES_PT_BR = [
  "\"{snippet}\"? Interessante.",
  "Você disse \"{snippet}\" — anotado.",
  "Espera, \"{snippet}\"? Vamos analisar isso.",
  "Calma — \"{snippet}\" é uma coisa ousada de dizer agora.",
  "Então sua opinião é \"{snippet}\"? Ok.",
];

const ECHO_PREFIXES_ZH_CN = [
  "\"{snippet}\"？有意思的看法。",
  "你说了\"{snippet}\"——记下了。",
  "等等，\"{snippet}\"？我们来分析一下。",
  "等等——现在说\"{snippet}\"有点大胆啊。",
  "所以你的看法是\"{snippet}\"？好吧。",
];

const ECHO_PREFIXES_ZH_TW = [
  "\"{snippet}\"？有意思的看法。",
  "你說了\"{snippet}\"——記下了。",
  "等等，\"{snippet}\"？我們來分析一下。",
  "等等——現在說\"{snippet}\"有點大膽啊。",
  "所以你的看法是\"{snippet}\"？好吧。",
];

const GRAVEYARD_BOT_LINES_FR = [
  "bon, ça a été rapide 💀",
  "RIP moi, gg",
  "qui m'a eu ??",
  "c'est ennuyeux, je vois tous les rôles maintenant 👀",
  "j'arrive pas à croire que je suis mort à la nuit 1",
  "au moins le pop-corn est bon ici en bas",
  "quelqu'un d'autre s'ennuie ici en bas ?",
  "ooh ce vote va être corsé",
  "j'aimerais pouvoir tous vous dire qui est la mafia",
  "j'écris depuis l'au-delà",
];

const GRAVEYARD_BOT_LINES_PT_BR = [
  "bom, isso foi rápido 💀",
  "RIP eu, gg",
  "quem me pegou??",
  "que tédio, agora vejo todos os papéis 👀",
  "não acredito que morri na noite 1",
  "pelo menos a pipoca aqui é boa",
  "mais alguém entediado aqui embaixo?",
  "ooh essa votação vai ficar quente",
  "queria poder contar pra vocês quem é a máfia",
  "digitando lá do além",
];

const GRAVEYARD_BOT_LINES_ZH_CN = [
  "好吧，这也太快了 💀",
  "安息吧我，gg",
  "谁干掉我的??",
  "好无聊，现在我能看到所有人的角色了 👀",
  "真不敢相信我第一晚就死了",
  "至少这里的爆米花还不错",
  "还有别人在这下面觉得无聊吗？",
  "哦这次投票要精彩了",
  "真希望能告诉你们谁是黑手党",
  "从阴间打字中",
];

const GRAVEYARD_BOT_LINES_ZH_TW = [
  "好吧，這也太快了 💀",
  "安息吧我，gg",
  "誰幹掉我的??",
  "好無聊，現在我能看到所有人的角色了 👀",
  "真不敢相信我第一晚就死了",
  "至少這裡的爆米花還不錯",
  "還有別人在這下面覺得無聊嗎？",
  "哦這次投票要精彩了",
  "真希望能告訴你們誰是黑手黨",
  "從陰間打字中",
];


function pickUnique(arr: string[], botId: number): string {
  if (arr.length <= 1) return arr[0] || "";
  const last = botLastMessage.get(botId);
  let choice = arr[Math.floor(Math.random() * arr.length)];
  let attempts = 0;
  while (choice === last && attempts < 5) {
    choice = arr[Math.floor(Math.random() * arr.length)];
    attempts++;
  }
  botLastMessage.set(botId, choice);
  return choice;
}

const GRAVEYARD_BOT_LINES_EN = [
  "well that was fast 💀",
  "RIP me, gg",
  "who got me??",
  "this is boring, I can see everyone's role now 👀",
  "can't believe I died N1",
  "at least the popcorn's good down here",
  "anyone else bored down here?",
  "ooh this vote is about to be spicy",
  "wish I could tell you all who the mafia is",
  "typing from the great beyond",
];
const GRAVEYARD_BOT_LINES_ES = [
  "vaya, qué rápido 💀",
  "descanse en paz, gg",
  "¿quién me eliminó?",
  "qué aburrido, ahora veo todos los roles 👀",
  "no puedo creer que morí la noche 1",
  "al menos las palomitas están buenas aquí",
  "¿alguien más aburrido aquí abajo?",
  "esta votación se va a poner interesante",
  "ojalá pudiera decirles quién es la mafia",
  "escribiendo desde el más allá",
];

const BOT_MESSAGES_EN = {
  general: [
    "I watched everyone last night. Someone's story doesn't line up.",
    "I've played enough rounds to know when someone's faking calm.",
    "Why is the room so quiet? Guilty people stay quiet.",
    "Call me paranoid but I always check alibis twice.",
    "If I die tonight, check the person who just changed the subject.",
    "I've been taking notes. Three people changed their story.",
    "The silence is louder than any accusation right now.",
    "Someone here is way too good at deflecting. That's a red flag.",
    "I'm watching how fast people type when cornered.",
    "Last round I trusted the wrong person. Never again.",
  ],
  accusation: [
    "I watched {name} carefully. Their reaction time was suspicious.",
    "{name} only speaks up when the pressure is on someone else. Classic deflection.",
    "Has anyone noticed {name} never votes first? They always wait to see where the wind blows.",
    "{name} said they were a civilian but their logic sounds like mafia covering tracks.",
    "I asked {name} a direct question and they answered with another question. Fishy.",
    "{name} went from silent to extremely defensive in two messages. Overcompensating?",
    "If you eliminate {name} and they're civilian, I'll take the blame. But I don't think so.",
    "{name} keeps saying 'trust me' — people who demand trust usually don't deserve it.",
    "I've played against {name} before. They use the same excuses every time they're mafia.",
    "{name} contradicted themselves between round one and now. Dead giveaway.",
  ],
  defense: [
    "I've been completely transparent since round one. Check my messages.",
    "Why would I risk drawing this much attention if I were mafia? Think about it.",
    "I voted to eliminate a bot last round. Why would mafia waste a vote on a bot?",
    "My story hasn't changed once. Can the accuser say the same?",
    "If I were mafia, I'd be much quieter. I'm arguing because I'm innocent and frustrated.",
    "Watch who benefits if you vote me out. That's the real mafia.",
    "I literally suggested a strategy that hurt mafia last round. Use your brain.",
    "Eliminate me and you'll lose a civilian. Then the mafia wins faster.",
    "I've been trying to coordinate the whole team. Does that sound like mafia behavior?",
    "The person accusing me hasn't offered a single piece of evidence. Just vibes.",
  ],
  agreement: [
    "Solid read. I was thinking the same thing but couldn't articulate it.",
    "That analysis is airtight. I'm locking in behind this.",
    "You just connected dots I missed. That's good detective work.",
    "I'm convinced. Let's vote and move to the next round.",
    "Finally someone speaking with logic instead of panic.",
    "Your reasoning is sound. I'll adjust my theory accordingly.",
  ],
  suspicion: [
    "Something feels manufactured about this discussion. Like it's being steered.",
    "Two people are pushing the same narrative from different angles. Coordinated?",
    "The mafia is definitely reading this chat. Watch for who stays invisible.",
    "I don't like how quickly the conversation moved away from the night results.",
    "Someone here is playing us like a fiddle. We need to wake up.",
    "The quietest player is often the most dangerous. Remember that.",
    "Every round the mafia survives, they get bolder. We need to strike now.",
    "I've seen this pattern before — fake confidence, redirect, eliminate a civilian.",
  ],
  response: [
    "Interesting angle, but you're missing the night-phase timeline.",
    "That would make sense if we had more players alive. Right now it's too risky.",
    "I see your point but the data doesn't support that conclusion.",
    "You might be right, but can you explain why the doctor didn't heal them?",
    "That's one interpretation. Here's another: what if the mafia wanted us to think that?",
    "Your theory relies on too many assumptions. Let's stick to what we know.",
    "I respect the take but I've been watching different signals.",
    "Convincing argument, but I've been burned by similar logic before. Cautious yes.",
    "You almost had me, but {name} actually has a solid alibi from round one.",
    "Partial credit — your first half is right, second half needs more proof.",
  ],
  nightMafia: [
    "Who do we take out? The loud one or the smart one?",
    "Let's hit the player asking too many questions. They're dangerous.",
    "If we eliminate {name}, the civilians lose their best analyst.",
    "Split the vote if we have to, but let's not leave evidence.",
    "The doctor might be watching. Pick someone unexpected.",
  ],
  nightDoctor: [
    "I have a feeling about tonight. Someone's going to need this save.",
    "Who's been the most helpful? That's who the mafia wants dead.",
    "My gut says protect the loudest voice — they're making the mafia nervous.",
  ],
  nightDetective: [
    "Time to get some intel. I'll check the player who's been too smooth.",
    "Who's hiding in plain sight? Let's find out.",
    "The quiet ones are always worth investigating first.",
  ],
  // Someone said the bot's own name directly
  calledOut: [
    "Me? I've said nothing but the truth this whole game. Check the logs.",
    "Wow, okay. Pointing at me changes nothing — I haven't been suspicious once.",
    "You can accuse me all you want, it won't hold up. I'm just playing logically.",
    "I'm the least suspicious person here honestly. Look at who's actually being quiet.",
    "Funny how the moment someone's cornered, they swing at me instead.",
    "Go ahead, vote me out. When I'm innocent, you'll wish you hadn't.",
  ],
  roleClaim: [
    "Anyone can type 'I'm the detective.' Where's your proof?",
    "Claiming a role this early is either brave or reckless. We'll see which.",
    "If that's true, why wait until now to say it?",
    "Interesting timing on that claim. What made you speak up right now?",
    "I'll believe it when the results back it up, not before.",
  ],
  deathTalk: [
    "That death changes everything. We need to rethink who we trust now.",
    "RIP. Let's not waste that. What did they say right before they died?",
    "Someone benefited from that death. Who does it point to?",
    "That's a big loss for the town if they were telling the truth.",
    "Convenient that they died right after speaking up, don't you think?",
  ],
  greeting: [
    "Hey. Let's figure this out together.",
    "Alright, everyone locked in? Let's get to work.",
    "Morning. Who's got theories?",
  ],
};

const BOT_MESSAGES_ES = {
  general: [
    "Observé a todos anoche. La historia de alguien no cuadra.",
    "He jugado suficientes rondas para saber cuándo alguien finge calma.",
    "¿Por qué está tan callada la sala? La gente culpable se queda callada.",
    "Llámenme paranoico, pero siempre reviso las coartadas dos veces.",
    "Si muero esta noche, revisen a quien acaba de cambiar de tema.",
    "He estado tomando notas. Tres personas cambiaron su historia.",
    "El silencio ahora mismo dice más que cualquier acusación.",
    "Alguien aquí es demasiado bueno para evadir preguntas. Eso es sospechoso.",
    "Estoy viendo qué tan rápido escribe la gente cuando la acorralan.",
    "La ronda pasada confié en la persona equivocada. Nunca más.",
  ],
  accusation: [
    "Observé a {name} con cuidado. Su tiempo de reacción fue sospechoso.",
    "{name} solo habla cuando la presión está sobre otra persona. Distracción clásica.",
    "¿Alguien notó que {name} nunca vota primero? Siempre espera a ver hacia dónde sopla el viento.",
    "{name} dijo que era civil, pero su lógica suena a mafia cubriendo sus huellas.",
    "Le hice una pregunta directa a {name} y respondió con otra pregunta. Sospechoso.",
    "{name} pasó de callado a extremadamente a la defensiva en dos mensajes. ¿Sobrecompensando?",
    "Si eliminan a {name} y resulta ser civil, asumo la culpa. Pero no lo creo.",
    "{name} sigue diciendo 'confíen en mí' — quien exige confianza normalmente no la merece.",
    "Ya he jugado contra {name} antes. Usa las mismas excusas cada vez que es mafia.",
    "{name} se contradijo entre la primera ronda y ahora. Se le nota.",
  ],
  defense: [
    "He sido completamente transparente desde la primera ronda. Revisen mis mensajes.",
    "¿Por qué arriesgaría tanta atención si fuera mafia? Piénsenlo.",
    "Voté para eliminar a un bot la ronda pasada. ¿Por qué la mafia desperdiciaría un voto en un bot?",
    "Mi historia no ha cambiado ni una vez. ¿Puede decir lo mismo quien me acusa?",
    "Si yo fuera mafia, estaría mucho más callado. Estoy discutiendo porque soy inocente y estoy frustrado.",
    "Miren quién se beneficia si me eliminan. Esa es la verdadera mafia.",
    "Literalmente sugerí una estrategia que perjudicó a la mafia la ronda pasada. Usen la cabeza.",
    "Elimínenme y perderán a un civil. Entonces la mafia gana más rápido.",
    "He estado tratando de coordinar a todo el equipo. ¿Eso suena a comportamiento de mafia?",
    "La persona que me acusa no ha dado ni una sola prueba. Solo intuición.",
  ],
  agreement: [
    "Buena lectura. Estaba pensando lo mismo pero no lo sabía expresar.",
    "Ese análisis es sólido. Me sumo a esa idea.",
    "Acabas de conectar puntos que se me pasaron. Buen trabajo de detective.",
    "Estoy convencido. Votemos y pasemos a la siguiente ronda.",
    "Por fin alguien habla con lógica en lugar de pánico.",
    "Tu razonamiento tiene sentido. Ajustaré mi teoría en consecuencia.",
  ],
  suspicion: [
    "Algo se siente fabricado en esta discusión. Como si alguien la estuviera dirigiendo.",
    "Dos personas están empujando la misma narrativa desde ángulos distintos. ¿Coordinado?",
    "La mafia seguro está leyendo este chat. Vigilen a quien se mantiene invisible.",
    "No me gusta lo rápido que la conversación se alejó de los resultados de la noche.",
    "Alguien aquí nos está manipulando como quiere. Necesitamos despertar.",
    "El jugador más callado suele ser el más peligroso. Recuérdenlo.",
    "Cada ronda que la mafia sobrevive, se vuelve más audaz. Debemos actuar ahora.",
    "Ya he visto este patrón antes: confianza falsa, redirigir, eliminar a un civil.",
  ],
  response: [
    "Ángulo interesante, pero te falta la línea de tiempo de la fase nocturna.",
    "Eso tendría sentido si tuviéramos más jugadores vivos. Ahora mismo es muy arriesgado.",
    "Entiendo tu punto, pero los datos no respaldan esa conclusión.",
    "Puede que tengas razón, pero ¿puedes explicar por qué el doctor no lo curó?",
    "Esa es una interpretación. Aquí va otra: ¿y si la mafia quería que pensáramos eso?",
    "Tu teoría depende de demasiadas suposiciones. Quedémonos con lo que sabemos.",
    "Respeto tu punto de vista, pero he estado observando otras señales.",
    "Argumento convincente, pero ya me han engañado con lógica similar antes. Cautela, sí.",
    "Casi me convences, pero {name} tiene una coartada sólida desde la primera ronda.",
    "Crédito parcial — la primera mitad tiene razón, la segunda necesita más pruebas.",
  ],
  nightMafia: [
    "¿A quién eliminamos? ¿Al escandaloso o al inteligente?",
    "Ataquemos al jugador que hace demasiadas preguntas. Es peligroso.",
    "Si eliminamos a {name}, los civiles pierden a su mejor analista.",
    "Dividamos el voto si es necesario, pero no dejemos evidencia.",
    "El doctor podría estar vigilando. Elijamos a alguien inesperado.",
  ],
  nightDoctor: [
    "Tengo un presentimiento sobre esta noche. Alguien va a necesitar esta cura.",
    "¿Quién ha sido más útil? A esa persona quiere matar la mafia.",
    "Mi instinto dice que proteja a la voz más fuerte — está poniendo nerviosa a la mafia.",
  ],
  nightDetective: [
    "Hora de conseguir información. Investigaré al jugador que ha sido demasiado convincente.",
    "¿Quién se esconde a plena vista? Vamos a averiguarlo.",
    "Los más callados siempre valen la pena investigarlos primero.",
  ],
  // Alguien mencionó el nombre del bot directamente
  calledOut: [
    "¿Yo? No he dicho más que la verdad en todo el juego. Revisen los mensajes.",
    "Vaya, está bien. Señalarme a mí no cambia nada — nunca he sido sospechoso.",
    "Pueden acusarme todo lo que quieran, no se va a sostener. Solo estoy jugando con lógica.",
    "Honestamente soy el menos sospechoso aquí. Miren quién realmente está callado.",
    "Qué curioso que en cuanto alguien se siente acorralado, me ataca a mí.",
    "Adelante, elimínenme. Cuando resulte que soy inocente, se van a arrepentir.",
  ],
  roleClaim: [
    "Cualquiera puede escribir 'soy el detective'. ¿Dónde está tu prueba?",
    "Reclamar un rol tan pronto es valiente o imprudente. Ya veremos cuál de las dos.",
    "Si eso es cierto, ¿por qué esperaste hasta ahora para decirlo?",
    "Qué momento tan interesante para esa afirmación. ¿Qué te hizo hablar justo ahora?",
    "Lo creeré cuando los resultados lo respalden, no antes.",
  ],
  deathTalk: [
    "Esa muerte lo cambia todo. Necesitamos repensar en quién confiamos ahora.",
    "Descanse en paz. No desperdiciemos eso. ¿Qué dijo justo antes de morir?",
    "Alguien se benefició de esa muerte. ¿A quién apunta eso?",
    "Es una gran pérdida para el pueblo si decía la verdad.",
    "Qué conveniente que muriera justo después de hablar, ¿no creen?",
  ],
  greeting: [
    "Hola. Averigüemos esto juntos.",
    "Bien, ¿todos listos? Manos a la obra.",
    "Buenos días. ¿Quién tiene teorías?",
  ],
};

const BOT_MESSAGES_FR = {
  general: [
    "J'ai observé tout le monde hier soir. L'histoire de quelqu'un ne colle pas.",
    "J'ai joué assez de manches pour savoir quand quelqu'un fait semblant d'être calme.",
    "Pourquoi la salle est si silencieuse ? Les coupables restent silencieux.",
    "Appelez-moi paranoïaque, mais je vérifie toujours les alibis deux fois.",
    "Si je meurs cette nuit, vérifiez la personne qui vient de changer de sujet.",
    "J'ai pris des notes. Trois personnes ont changé leur histoire.",
    "Le silence en dit plus long que n'importe quelle accusation en ce moment.",
    "Quelqu'un ici est bien trop doué pour esquiver. C'est un signal d'alarme.",
    "Je regarde à quelle vitesse les gens tapent quand ils sont acculés.",
    "La manche dernière, j'ai fait confiance à la mauvaise personne. Plus jamais.",
  ],
  accusation: [
    "J'ai observé {name} attentivement. Son temps de réaction était suspect.",
    "{name} ne parle que quand la pression est sur quelqu'un d'autre. Détournement classique.",
    "Quelqu'un a remarqué que {name} ne vote jamais en premier ? Il attend toujours de voir d'où vient le vent.",
    "{name} a dit être civil mais sa logique ressemble à de la mafia qui couvre ses traces.",
    "J'ai posé une question directe à {name} et il a répondu par une autre question. Louche.",
    "{name} est passé du silence à l'extrême défensive en deux messages. Surcompensation ?",
    "Si vous éliminez {name} et qu'il est civil, j'assume la responsabilité. Mais je ne pense pas.",
    "{name} n'arrête pas de dire 'faites-moi confiance' — ceux qui exigent la confiance ne la méritent généralement pas.",
    "J'ai déjà joué contre {name}. Il utilise les mêmes excuses à chaque fois qu'il est mafia.",
    "{name} s'est contredit entre le premier tour et maintenant. Ça se voit.",
  ],
  defense: [
    "J'ai été complètement transparent depuis le premier tour. Vérifiez mes messages.",
    "Pourquoi je risquerais autant d'attention si j'étais mafia ? Réfléchissez-y.",
    "J'ai voté pour éliminer un bot la manche dernière. Pourquoi la mafia gaspillerait un vote sur un bot ?",
    "Mon histoire n'a pas changé une seule fois. Est-ce que l'accusateur peut en dire autant ?",
    "Si j'étais mafia, je serais beaucoup plus silencieux. Je discute parce que je suis innocent et frustré.",
    "Regardez qui profite si vous m'éliminez. Voilà la vraie mafia.",
    "J'ai littéralement suggéré une stratégie qui a nui à la mafia la manche dernière. Utilisez votre cerveau.",
    "Éliminez-moi et vous perdrez un civil. Alors la mafia gagne plus vite.",
    "J'ai essayé de coordonner toute l'équipe. Est-ce que ça ressemble à un comportement de mafia ?",
    "La personne qui m'accuse n'a offert aucune preuve. Juste des impressions.",
  ],
  agreement: [
    "Bonne lecture. Je pensais la même chose sans pouvoir l'exprimer.",
    "Cette analyse est béton. Je m'aligne là-dessus.",
    "Tu viens de relier des points que j'avais manqués. Bon travail de détective.",
    "Je suis convaincu. Votons et passons au tour suivant.",
    "Enfin quelqu'un qui parle avec logique au lieu de panique.",
    "Ton raisonnement tient la route. J'ajuste ma théorie en conséquence.",
  ],
  suspicion: [
    "Cette discussion semble fabriquée. Comme si elle était orchestrée.",
    "Deux personnes poussent le même récit sous des angles différents. Coordonné ?",
    "La mafia lit sûrement ce chat. Surveillez qui reste invisible.",
    "Je n'aime pas la vitesse à laquelle la conversation s'est éloignée des résultats de la nuit.",
    "Quelqu'un ici nous manipule comme il veut. Il faut se réveiller.",
    "Le joueur le plus silencieux est souvent le plus dangereux. Souvenez-vous-en.",
    "Chaque manche où la mafia survit, elle devient plus audacieuse. Il faut agir maintenant.",
    "J'ai déjà vu ce schéma — fausse confiance, redirection, élimination d'un civil.",
  ],
  response: [
    "Angle intéressant, mais tu oublies la chronologie de la phase nocturne.",
    "Ça aurait du sens s'il restait plus de joueurs vivants. Là, c'est trop risqué.",
    "Je vois ton point mais les données ne soutiennent pas cette conclusion.",
    "Tu as peut-être raison, mais peux-tu expliquer pourquoi le médecin ne l'a pas soigné ?",
    "C'est une interprétation. En voici une autre : et si la mafia voulait qu'on pense ça ?",
    "Ta théorie repose sur trop de suppositions. Tenons-nous-en à ce qu'on sait.",
    "Je respecte ton avis mais j'observe d'autres signaux.",
    "Argument convaincant, mais je me suis déjà fait avoir par une logique similaire. Prudence, oui.",
    "Tu m'as presque eu, mais {name} a en fait un alibi solide depuis le premier tour.",
    "Crédit partiel — ta première moitié est juste, la seconde a besoin de plus de preuves.",
  ],
  nightMafia: [
    "Qui élimine-t-on ? Le bruyant ou l'intelligent ?",
    "Frappons le joueur qui pose trop de questions. Il est dangereux.",
    "Si on élimine {name}, les civils perdent leur meilleur analyste.",
    "Partageons le vote si nécessaire, mais ne laissons pas de preuves.",
    "Le médecin surveille peut-être. Choisissons quelqu'un d'inattendu.",
  ],
  nightDoctor: [
    "J'ai un pressentiment pour ce soir. Quelqu'un aura besoin de ce sauvetage.",
    "Qui a été le plus utile ? C'est celui-là que la mafia veut mort.",
    "Mon instinct dit de protéger la voix la plus forte — elle rend la mafia nerveuse.",
  ],
  nightDetective: [
    "Il est temps d'obtenir des infos. Je vais vérifier le joueur qui a été trop lisse.",
    "Qui se cache à la vue de tous ? Découvrons-le.",
    "Les plus silencieux méritent toujours d'être enquêtés en premier.",
  ],
  calledOut: [
    "Moi ? Je n'ai dit que la vérité depuis le début de la partie. Vérifiez les journaux.",
    "Waouh, d'accord. Me pointer du doigt ne change rien — je n'ai jamais été suspect.",
    "Vous pouvez m'accuser autant que vous voulez, ça ne tiendra pas. Je joue juste logiquement.",
    "Honnêtement je suis la personne la moins suspecte ici. Regardez qui est vraiment silencieux.",
    "Marrant comme dès que quelqu'un est acculé, il s'en prend à moi.",
    "Allez-y, éliminez-moi. Quand je serai innocent, vous le regretterez.",
  ],
  roleClaim: [
    "N'importe qui peut écrire 'je suis le détective.' Où sont tes preuves ?",
    "Revendiquer un rôle si tôt est soit courageux soit imprudent. On verra bien.",
    "Si c'est vrai, pourquoi attendre maintenant pour le dire ?",
    "Timing intéressant pour cette affirmation. Qu'est-ce qui t'a poussé à parler maintenant ?",
    "J'y croirai quand les résultats le confirmeront, pas avant.",
  ],
  deathTalk: [
    "Cette mort change tout. On doit repenser à qui on fait confiance maintenant.",
    "RIP. Ne gâchons pas ça. Qu'a-t-il dit juste avant de mourir ?",
    "Quelqu'un a profité de cette mort. Vers qui ça pointe ?",
    "C'est une grosse perte pour la ville s'il disait la vérité.",
    "Pratique qu'il soit mort juste après avoir parlé, non ?",
  ],
  greeting: [
    "Salut. Réglons ça ensemble.",
    "Bon, tout le monde est prêt ? Au travail.",
    "Bonjour. Qui a des théories ?",
  ],
};

const BOT_MESSAGES_PT_BR = {
  general: [
    "Observei todo mundo ontem à noite. A história de alguém não bate.",
    "Já joguei rodadas suficientes para saber quando alguém finge calma.",
    "Por que a sala está tão quieta? Gente culpada fica quieta.",
    "Pode me chamar de paranoico, mas sempre verifico os álibis duas vezes.",
    "Se eu morrer esta noite, verifiquem quem acabou de mudar de assunto.",
    "Estive anotando. Três pessoas mudaram de história.",
    "O silêncio agora fala mais alto que qualquer acusação.",
    "Alguém aqui é bom demais em desviar. Isso é sinal de alerta.",
    "Estou observando a velocidade com que as pessoas digitam quando encurraladas.",
    "Na rodada passada confiei na pessoa errada. Nunca mais.",
  ],
  accusation: [
    "Observei {name} com cuidado. O tempo de reação foi suspeito.",
    "{name} só fala quando a pressão está em outra pessoa. Desvio clássico.",
    "Alguém notou que {name} nunca vota primeiro? Sempre espera ver de onde vem o vento.",
    "{name} disse que era civil, mas a lógica soa como máfia cobrindo rastros.",
    "Fiz uma pergunta direta a {name} e ele respondeu com outra pergunta. Suspeito.",
    "{name} foi de calado a extremamente defensivo em duas mensagens. Supercompensando?",
    "Se eliminarem {name} e ele for civil, assumo a culpa. Mas não acho que seja.",
    "{name} vive dizendo 'confiem em mim' — quem exige confiança geralmente não a merece.",
    "Já joguei contra {name} antes. Usa as mesmas desculpas toda vez que é máfia.",
    "{name} se contradisse entre a primeira rodada e agora. Na cara.",
  ],
  defense: [
    "Tenho sido totalmente transparente desde a primeira rodada. Vejam minhas mensagens.",
    "Por que eu arriscaria tanta atenção se fosse máfia? Pensem nisso.",
    "Votei para eliminar um bot na rodada passada. Por que a máfia desperdiçaria um voto num bot?",
    "Minha história não mudou nem uma vez. O acusador pode dizer o mesmo?",
    "Se eu fosse máfia, estaria bem mais quieto. Estou discutindo porque sou inocente e frustrado.",
    "Vejam quem se beneficia se me eliminarem. Essa é a verdadeira máfia.",
    "Literalmente sugeri uma estratégia que prejudicou a máfia na rodada passada. Usem a cabeça.",
    "Eliminem-me e vão perder um civil. Aí a máfia vence mais rápido.",
    "Tenho tentado coordenar toda a equipe. Isso parece comportamento de máfia?",
    "A pessoa que me acusa não apresentou nenhuma prova. Só achismo.",
  ],
  agreement: [
    "Boa leitura. Eu pensava o mesmo, mas não conseguia explicar.",
    "Essa análise é sólida. Estou fechando com essa ideia.",
    "Você acabou de conectar pontos que eu não vi. Bom trabalho de detetive.",
    "Estou convencido. Vamos votar e ir para a próxima rodada.",
    "Finalmente alguém falando com lógica em vez de pânico.",
    "Seu raciocínio faz sentido. Vou ajustar minha teoria.",
  ],
  suspicion: [
    "Algo parece forjado nessa discussão. Como se estivesse sendo conduzida.",
    "Duas pessoas estão empurrando a mesma narrativa de ângulos diferentes. Coordenado?",
    "A máfia com certeza está lendo esse chat. Fiquem de olho em quem fica invisível.",
    "Não gostei da rapidez com que a conversa saiu dos resultados da noite.",
    "Alguém aqui está nos manipulando à vontade. Precisamos acordar.",
    "O jogador mais quieto costuma ser o mais perigoso. Lembrem-se disso.",
    "A cada rodada que a máfia sobrevive, ela fica mais ousada. Precisamos agir agora.",
    "Já vi esse padrão antes — confiança falsa, redirecionar, eliminar um civil.",
  ],
  response: [
    "Ângulo interessante, mas você está esquecendo a linha do tempo da fase noturna.",
    "Isso faria sentido se tivéssemos mais jogadores vivos. Agora é arriscado demais.",
    "Entendo seu ponto, mas os dados não sustentam essa conclusão.",
    "Pode ser que você tenha razão, mas pode explicar por que o médico não o curou?",
    "Essa é uma interpretação. Aqui vai outra: e se a máfia quisesse que pensássemos isso?",
    "Sua teoria depende de suposições demais. Vamos ficar com o que sabemos.",
    "Respeito sua visão, mas tenho observado outros sinais.",
    "Argumento convincente, mas já me enganaram com lógica parecida antes. Cautela, sim.",
    "Quase me convenceu, mas {name} tem um álibi sólido desde a primeira rodada.",
    "Crédito parcial — a primeira metade está certa, a segunda precisa de mais provas.",
  ],
  nightMafia: [
    "Quem a gente elimina? O escandaloso ou o inteligente?",
    "Vamos pegar quem está fazendo perguntas demais. É perigoso.",
    "Se eliminarmos {name}, os civis perdem o melhor analista deles.",
    "Dividam o voto se precisar, mas não deixem evidências.",
    "O médico pode estar vigiando. Escolham alguém inesperado.",
  ],
  nightDoctor: [
    "Tenho um pressentimento sobre hoje à noite. Alguém vai precisar dessa cura.",
    "Quem tem sido mais útil? É essa pessoa que a máfia quer morta.",
    "Meu instinto diz para proteger a voz mais forte — está deixando a máfia nervosa.",
  ],
  nightDetective: [
    "Hora de conseguir informação. Vou investigar quem tem sido convincente demais.",
    "Quem está se escondendo à vista de todos? Vamos descobrir.",
    "Os mais quietos sempre valem a pena investigar primeiro.",
  ],
  calledOut: [
    "Eu? Só disse a verdade o jogo inteiro. Vejam o histórico.",
    "Uau, tudo bem. Apontar pra mim não muda nada — nunca fui suspeito.",
    "Podem me acusar à vontade, não vai colar. Só estou jogando com lógica.",
    "Honestamente sou o menos suspeito aqui. Vejam quem está realmente calado.",
    "Engraçado como, assim que alguém se sente encurralado, vem em cima de mim.",
    "Vai lá, me eliminem. Quando eu for inocente, vocês vão se arrepender.",
  ],
  roleClaim: [
    "Qualquer um pode digitar 'sou o detetive.' Cadê a prova?",
    "Reivindicar um papel tão cedo é corajoso ou imprudente. Vamos ver qual.",
    "Se isso é verdade, por que esperar até agora para dizer?",
    "Timing interessante pra essa afirmação. O que te fez falar agora?",
    "Vou acreditar quando os resultados confirmarem, não antes.",
  ],
  deathTalk: [
    "Essa morte muda tudo. Precisamos repensar em quem confiar agora.",
    "Descanse em paz. Não vamos desperdiçar isso. O que ele disse antes de morrer?",
    "Alguém se beneficiou dessa morte. Pra quem isso aponta?",
    "É uma grande perda pra cidade se ele estava falando a verdade.",
    "Que conveniente ele morrer logo depois de falar, não acham?",
  ],
  greeting: [
    "Oi. Vamos resolver isso juntos.",
    "Beleza, todo mundo pronto? Vamos ao trabalho.",
    "Bom dia. Quem tem teorias?",
  ],
};

const BOT_MESSAGES_ZH_CN = {
  general: [
    "我昨晚观察了每个人。有人的说法对不上。",
    "我玩过的场次够多了，能看出谁在假装冷静。",
    "为什么房间这么安静？有罪的人才会保持沉默。",
    "说我多疑也好，我总是把不在场证明核实两遍。",
    "如果我今晚死了，去查一下刚才转移话题的那个人。",
    "我一直在做笔记。有三个人改变了说法。",
    "现在的沉默比任何指控都更能说明问题。",
    "这里有人太擅长回避问题了。这是个危险信号。",
    "我在观察大家被逼问时打字的速度。",
    "上一轮我信错了人。再也不会了。",
  ],
  accusation: [
    "我仔细观察了 {name}。他的反应时间很可疑。",
    "{name} 只有在压力转到别人身上时才开口。典型的转移视线。",
    "有人注意到 {name} 从不第一个投票吗？他总是等着看风向。",
    "{name} 说自己是平民，但他的逻辑听起来像黑手党在掩盖行踪。",
    "我直接问了 {name} 一个问题，他却用另一个问题回答我。可疑。",
    "{name} 在两条消息内从沉默变得极度防备。是过度补偿吗？",
    "如果你们淘汰 {name} 而他是平民，我来负责。但我不这么认为。",
    "{name} 一直说'相信我'——要求别人信任的人通常不值得信任。",
    "我以前和 {name} 交过手。他每次是黑手党时都用同样的借口。",
    "{name} 从第一轮到现在自相矛盾。明显破绽。",
  ],
  defense: [
    "从第一轮开始我一直很坦诚。看看我的发言记录。",
    "如果我是黑手党，我为什么要冒险引起这么多注意？想想看。",
    "上一轮我投票淘汰了一个机器人。黑手党为什么要在机器人身上浪费一票？",
    "我的说法从没变过。指控我的人能这么说吗？",
    "如果我是黑手党，我会安静得多。我争辩是因为我无辜又沮丧。",
    "看看谁能从淘汰我中获利。那才是真正的黑手党。",
    "我上一轮明明提出了一个伤害黑手党的策略。动动脑子。",
    "淘汰我，你们就会失去一个平民。那样黑手党会更快获胜。",
    "我一直在努力协调整个团队。这像是黑手党的行为吗？",
    "指控我的人一个证据都没提供。全是感觉。",
  ],
  agreement: [
    "说得好。我也是这么想的，只是说不出来。",
    "这个分析很扎实。我支持这个观点。",
    "你把我漏掉的线索连起来了。侦探式的好功夫。",
    "我信了。我们投票然后进入下一轮吧。",
    "终于有人用逻辑说话而不是恐慌了。",
    "你的推理站得住脚。我会相应调整我的判断。",
  ],
  suspicion: [
    "这场讨论感觉像是被人为操纵的。像是有人在引导。",
    "有两个人从不同角度在推同一个说法。是配合好的吗？",
    "黑手党肯定在看这个聊天。留意谁一直不出声。",
    "我不喜欢话题这么快就偏离了夜晚的结果。",
    "这里有人在随意操纵我们。我们得清醒过来。",
    "最安静的玩家往往最危险。记住这一点。",
    "黑手党每活过一轮就会变得更大胆。我们现在就得行动。",
    "这种套路我见过——假装自信、转移话题、淘汰一个平民。",
  ],
  response: [
    "角度有意思，但你漏掉了夜晚阶段的时间线。",
    "如果还有更多玩家活着，这说得通。但现在风险太大了。",
    "我明白你的意思，但数据不支持这个结论。",
    "你可能是对的，但你能解释一下医生为什么没救他吗？",
    "那是一种解读。这是另一种：如果黑手党就是想让我们这么想呢？",
    "你的理论建立在太多假设上。我们还是坚持已知的事实吧。",
    "我尊重这个看法，但我一直在关注其他迹象。",
    "论点很有说服力，但我以前被类似的逻辑坑过。谨慎一点没错。",
    "你差点说服我了，但 {name} 从第一轮起就有一个可靠的不在场证明。",
    "部分认可——你说的前半段对，后半段还需要更多证据。",
  ],
  nightMafia: [
    "我们淘汰谁？话多的那个还是聪明的那个？",
    "干掉那个问题太多的玩家。他很危险。",
    "如果我们淘汰 {name}，平民会失去他们最强的分析者。",
    "必要的话就分散票数，但别留下证据。",
    "医生可能在盯着。选一个出乎意料的人。",
  ],
  nightDoctor: [
    "我对今晚有种预感。有人会需要这次救援。",
    "谁最有帮助？那就是黑手党想除掉的人。",
    "我的直觉说要保护声音最大的那个人——他让黑手党很紧张。",
  ],
  nightDetective: [
    "该去查点情报了。我要调查那个表现得太顺滑的玩家。",
    "谁在光天化日下藏着？我们来查清楚。",
    "最安静的人总是最值得先调查的。",
  ],
  calledOut: [
    "我？我这整场游戏都只说实话。查查记录吧。",
    "哇，好吧。指着我并不能改变什么——我从没可疑过。",
    "你们随便指控我，站不住脚的。我只是在用逻辑玩游戏。",
    "老实说我是这里最不可疑的人。看看谁才是真的沉默。",
    "有意思，一旦有人被逼急了，就转而攻击我。",
    "来吧，淘汰我。等发现我是无辜的，你们会后悔的。",
  ],
  roleClaim: [
    "谁都能打字说'我是侦探。'证据在哪？",
    "这么早就声称身份，要么是勇敢要么是鲁莽。我们等着看是哪种。",
    "如果这是真的，为什么等到现在才说？",
    "这个时间点声称身份很有意思。是什么让你现在才开口？",
    "等结果证实了我才会相信，之前不会。",
  ],
  deathTalk: [
    "这次死亡改变了一切。我们现在得重新考虑该信任谁。",
    "安息吧。别浪费这个信息。他死前说了什么？",
    "有人从这次死亡中获益了。指向谁？",
    "如果他说的是实话，这对镇上来说是个大损失。",
    "他刚说完话就死了，真是巧啊，你们不觉得吗？",
  ],
  greeting: [
    "嘿。我们一起来搞清楚这件事吧。",
    "好了，大家都准备好了吗？开始干活吧。",
    "早上好。谁有理论？",
  ],
};

const BOT_MESSAGES_ZH_TW = {
  general: [
    "我昨晚觀察了每個人。有人的說法對不上。",
    "我玩過的場次夠多了，能看出誰在假裝冷靜。",
    "為什麼房間這麼安靜？有罪的人才會保持沉默。",
    "說我多疑也好，我總是把不在場證明核實兩遍。",
    "如果我今晚死了，去查一下剛才轉移話題的那個人。",
    "我一直在做筆記。有三個人改變了說法。",
    "現在的沉默比任何指控都更能說明問題。",
    "這裡有人太擅長迴避問題了。這是個危險訊號。",
    "我在觀察大家被逼問時打字的速度。",
    "上一輪我信錯了人。再也不會了。",
  ],
  accusation: [
    "我仔細觀察了 {name}。他的反應時間很可疑。",
    "{name} 只有在壓力轉到別人身上時才開口。典型的轉移視線。",
    "有人注意到 {name} 從不第一個投票嗎？他總是等著看風向。",
    "{name} 說自己是平民，但他的邏輯聽起來像黑手黨在掩蓋行蹤。",
    "我直接問了 {name} 一個問題，他卻用另一個問題回答我。可疑。",
    "{name} 在兩條訊息內從沉默變得極度防備。是過度補償嗎？",
    "如果你們淘汰 {name} 而他是平民，我來負責。但我不這麼認為。",
    "{name} 一直說「相信我」——要求別人信任的人通常不值得信任。",
    "我以前和 {name} 交過手。他每次是黑手黨時都用同樣的藉口。",
    "{name} 從第一輪到現在自相矛盾。明顯破綻。",
  ],
  defense: [
    "從第一輪開始我一直很坦誠。看看我的發言紀錄。",
    "如果我是黑手黨，我為什麼要冒險引起這麼多注意？想想看。",
    "上一輪我投票淘汰了一個機器人。黑手黨為什麼要在機器人身上浪費一票？",
    "我的說法從沒變過。指控我的人能這麼說嗎？",
    "如果我是黑手黨，我會安靜得多。我爭辯是因為我無辜又沮喪。",
    "看看誰能從淘汰我中獲利。那才是真正的黑手黨。",
    "我上一輪明明提出了一個傷害黑手黨的策略。動動腦子。",
    "淘汰我，你們就會失去一個平民。那樣黑手黨會更快獲勝。",
    "我一直在努力協調整個團隊。這像是黑手黨的行為嗎？",
    "指控我的人一個證據都沒提供。全是感覺。",
  ],
  agreement: [
    "說得好。我也是這麼想的，只是說不出來。",
    "這個分析很扎實。我支持這個觀點。",
    "你把我漏掉的線索連起來了。偵探式的好功夫。",
    "我信了。我們投票然後進入下一輪吧。",
    "終於有人用邏輯說話而不是恐慌了。",
    "你的推理站得住腳。我會相應調整我的判斷。",
  ],
  suspicion: [
    "這場討論感覺像是被人為操縱的。像是有人在引導。",
    "有兩個人從不同角度在推同一個說法。是配合好的嗎？",
    "黑手黨肯定在看這個聊天。留意誰一直不出聲。",
    "我不喜歡話題這麼快就偏離了夜晚的結果。",
    "這裡有人在隨意操縱我們。我們得清醒過來。",
    "最安靜的玩家往往最危險。記住這一點。",
    "黑手黨每活過一輪就會變得更大膽。我們現在就得行動。",
    "這種套路我見過——假裝自信、轉移話題、淘汰一個平民。",
  ],
  response: [
    "角度有意思，但你漏掉了夜晚階段的時間線。",
    "如果還有更多玩家活著，這說得通。但現在風險太大了。",
    "我明白你的意思，但數據不支持這個結論。",
    "你可能是對的，但你能解釋一下醫生為什麼沒救他嗎？",
    "那是一種解讀。這是另一種：如果黑手黨就是想讓我們這麼想呢？",
    "你的理論建立在太多假設上。我們還是堅持已知的事實吧。",
    "我尊重這個看法，但我一直在關注其他跡象。",
    "論點很有說服力，但我以前被類似的邏輯坑過。謹慎一點沒錯。",
    "你差點說服我了，但 {name} 從第一輪起就有一個可靠的不在場證明。",
    "部分認可——你說的前半段對，後半段還需要更多證據。",
  ],
  nightMafia: [
    "我們淘汰誰？話多的那個還是聰明的那個？",
    "幹掉那個問題太多的玩家。他很危險。",
    "如果我們淘汰 {name}，平民會失去他們最強的分析者。",
    "必要的話就分散票數，但別留下證據。",
    "醫生可能在盯著。選一個出乎意料的人。",
  ],
  nightDoctor: [
    "我對今晚有種預感。有人會需要這次救援。",
    "誰最有幫助？那就是黑手黨想除掉的人。",
    "我的直覺說要保護聲音最大的那個人——他讓黑手黨很緊張。",
  ],
  nightDetective: [
    "該去查點情報了。我要調查那個表現得太順滑的玩家。",
    "誰在光天化日下藏著？我們來查清楚。",
    "最安靜的人總是最值得先調查的。",
  ],
  calledOut: [
    "我？我這整場遊戲都只說實話。查查紀錄吧。",
    "哇，好吧。指著我並不能改變什麼——我從沒可疑過。",
    "你們隨便指控我，站不住腳的。我只是在用邏輯玩遊戲。",
    "老實說我是這裡最不可疑的人。看看誰才是真的沉默。",
    "有意思，一旦有人被逼急了，就轉而攻擊我。",
    "來吧，淘汰我。等發現我是無辜的，你們會後悔的。",
  ],
  roleClaim: [
    "誰都能打字說「我是偵探。」證據在哪？",
    "這麼早就聲稱身份，要麼是勇敢要麼是魯莽。我們等著看是哪種。",
    "如果這是真的，為什麼等到現在才說？",
    "這個時間點聲稱身份很有意思。是什麼讓你現在才開口？",
    "等結果證實了我才會相信，之前不會。",
  ],
  deathTalk: [
    "這次死亡改變了一切。我們現在得重新考慮該信任誰。",
    "安息吧。別浪費這個資訊。他死前說了什麼？",
    "有人從這次死亡中獲益了。指向誰？",
    "如果他說的是實話，這對鎮上來說是個大損失。",
    "他剛說完話就死了，真是巧啊，你們不覺得嗎？",
  ],
  greeting: [
    "嘿。我們一起來搞清楚這件事吧。",
    "好了，大家都準備好了嗎？開始幹活吧。",
    "早安。誰有理論？",
  ],
};

function getBotMessages(lang: string | undefined) {
  const BOT_MESSAGE_POOLS: Record<string, typeof BOT_MESSAGES_EN> = { en: BOT_MESSAGES_EN, es: BOT_MESSAGES_ES, fr: BOT_MESSAGES_FR, "pt-BR": BOT_MESSAGES_PT_BR, "zh-CN": BOT_MESSAGES_ZH_CN, "zh-TW": BOT_MESSAGES_ZH_TW };
  return BOT_MESSAGE_POOLS[normalizeLang(lang)];
}

function getEchoPrefixes(lang: string | undefined) {
  const ECHO_PREFIX_POOLS: Record<string, string[]> = { en: ECHO_PREFIXES_EN, es: ECHO_PREFIXES_ES, fr: ECHO_PREFIXES_FR, "pt-BR": ECHO_PREFIXES_PT_BR, "zh-CN": ECHO_PREFIXES_ZH_CN, "zh-TW": ECHO_PREFIXES_ZH_TW };
  return ECHO_PREFIX_POOLS[normalizeLang(lang)];
}

// Recognizes two simple patterns in mafia-chat messages:
//   "you select/pick/choose/target/kill NAME"  -> command bots to target NAME
//   "I select/pick/choose/'m picking/'ll pick NAME" -> bots should avoid NAME
// (assume the human is already handling that target themselves)
// Case-insensitive, English only for now (matches the phrasing requested).
function parseMafiaChatCommand(content: string, candidates: Player[]): { kind: 'command' | 'avoid'; targetId: number } | null {
  const lower = content.toLowerCase();

  const findNamedPlayer = (afterIndex: number): Player | null => {
    const rest = lower.slice(afterIndex);
    // Match the longest candidate name first so "Bot_Alpha_315" beats a
    // shorter name that happens to be a substring of another.
    const sorted = [...candidates].sort((a, b) => b.name.length - a.name.length);
    for (const p of sorted) {
      if (rest.includes(p.name.toLowerCase())) return p;
    }
    return null;
  };

  const commandMatch = lower.match(/\byou\s+(?:should\s+)?(?:select|pick|choose|target|kill)\b/);
  if (commandMatch && commandMatch.index !== undefined) {
    const target = findNamedPlayer(commandMatch.index + commandMatch[0].length);
    if (target) return { kind: 'command', targetId: target.id };
  }

  const avoidMatch = lower.match(/\bi(?:'m| am|'ll| will)?\s+(?:select|selecting|pick|picking|choose|choosing|go(?:ing)?\s+with|going\s+for)\b/);
  if (avoidMatch && avoidMatch.index !== undefined) {
    const target = findNamedPlayer(avoidMatch.index + avoidMatch[0].length);
    if (target) return { kind: 'avoid', targetId: target.id };
  }

  return null;
}

// Reads an actual human message and picks the bot response category that best
// matches what was said, instead of only checking a couple of keywords.
function classifyMessage(msgLower: string, players: Player[], bot: Player, alivePlayers: Player[], lang: string | undefined, personality: typeof BOT_PERSONALITY_DEFAULTS = BOT_PERSONALITY_DEFAULTS) {
  const mentionedPlayer = players.find((p: Player) => p.name && msgLower.includes(p.name.toLowerCase()) && p.id !== bot.id && p.isAlive);

  const ROLE_WORDS: Record<string, string[]> = {
    en: ["i'm the detective", "i am the detective", "i'm the doctor", "i am the doctor", "i'm detective", "i'm doctor", "claim detective", "claim doctor", "i am detective", "i am doctor"],
    es: ["soy el detective", "soy detective", "soy la doctora", "soy el doctor", "soy doctor", "digo que soy detective", "digo que soy doctor"],
    fr: ["je suis le détective", "je suis détective", "je suis la doctoresse", "je suis le docteur", "je suis médecin", "je prétends être détective", "je prétends être médecin"],
    "pt-BR": ["sou o detetive", "sou detetive", "sou a médica", "sou o médico", "sou médico", "afirmo ser detetive", "afirmo ser médico"],
    "zh-CN": ["我是侦探", "我是医生", "我是医师", "我声称是侦探", "我声称是医生"],
    "zh-TW": ["我是偵探", "我是醫生", "我是醫師", "我聲稱是偵探", "我聲稱是醫生"],
  };
  const roleWords = ROLE_WORDS[normalizeLang(lang)];
  if (roleWords.some(w => msgLower.includes(w))) {
    return { category: "roleClaim" as const, targetName: undefined };
  }

  const DEATH_WORDS: Record<string, string[]> = {
    en: ["died", "dead", "killed last night", "who died", "rip", "eliminated"],
    es: ["murió", "muerto", "muerta", "mataron anoche", "quién murió", "quien murio", "qepd", "descanse en paz", "eliminado", "eliminada"],
    fr: ["mort", "morte", "tué", "tuée", "qui est mort", "rip", "éliminé", "éliminée"],
    "pt-BR": ["morreu", "morto", "morta", "mataram ontem à noite", "quem morreu", "descanse em paz", "eliminado", "eliminada"],
    "zh-CN": ["死了", "死亡", "昨晚被杀", "谁死了", "安息", "被淘汰"],
    "zh-TW": ["死了", "死亡", "昨晚被殺", "誰死了", "安息", "被淘汰"],
  };
  const deathWords = DEATH_WORDS[normalizeLang(lang)];
  if (deathWords.some(w => msgLower.includes(w))) {
    return { category: "deathTalk" as const, targetName: undefined };
  }

  const ACCUSATION_WORDS: Record<string, string[]> = {
    en: ["mafia", "sus", "vote", "kill", "suspicious", "guilty", "lying"],
    es: ["mafia", "sospechoso", "sospechosa", "vota", "votar", "matar", "culpable", "mintiendo", "miente"],
    fr: ["mafia", "suspect", "suspecte", "vote", "voter", "tuer", "coupable", "mensonge", "menteur", "menteuse"],
    "pt-BR": ["máfia", "suspeito", "suspeita", "vote", "votar", "matar", "culpado", "mentindo", "mente"],
    "zh-CN": ["黑手党", "可疑", "投票", "杀", "有罪", "撒谎", "说谎"],
    "zh-TW": ["黑手黨", "可疑", "投票", "殺", "有罪", "撒謊", "說謊"],
  };
  const accusationWords = ACCUSATION_WORDS[normalizeLang(lang)];
  const DEFENSE_WORDS: Record<string, string[]> = {
    en: ["innocent", "not me", "trust me", "i'm not", "im not", "i swear"],
    es: ["inocente", "no fui yo", "confía en mí", "confia en mi", "yo no", "lo juro"],
    fr: ["innocent", "innocente", "pas moi", "fais-moi confiance", "je ne suis pas", "je le jure"],
    "pt-BR": ["inocente", "não fui eu", "confie em mim", "eu não", "eu juro"],
    "zh-CN": ["无辜", "不是我", "相信我", "我发誓"],
    "zh-TW": ["無辜", "不是我", "相信我", "我發誓"],
  };
  const defenseWords = DEFENSE_WORDS[normalizeLang(lang)];
  const AGREEMENT_WORDS: Record<string, string[]> = {
    en: ["agree", "yes", "you're right", "youre right", "exactly", "true", "same"],
    es: ["de acuerdo", "sí", "si", "tienes razón", "tienes razon", "exacto", "verdad", "igual"],
    fr: ["d'accord", "oui", "tu as raison", "exactement", "vrai", "pareil"],
    "pt-BR": ["concordo", "sim", "você tem razão", "exato", "verdade", "igual"],
    "zh-CN": ["同意", "是的", "你说得对", "没错", "对", "一样"],
    "zh-TW": ["同意", "是的", "你說得對", "沒錯", "對", "一樣"],
  };
  const agreementWords = AGREEMENT_WORDS[normalizeLang(lang)];
  const GREETING_WORDS: Record<string, string[]> = {
    en: ["hey", "hi ", "hello", "morning", "good morning", "gm"],
    es: ["hola", "buenos días", "buenos dias", "buen día", "buen dia"],
    fr: ["salut", "bonjour", "coucou", "bonsoir"],
    "pt-BR": ["oi", "olá", "bom dia", "boa noite"],
    "zh-CN": ["你好", "早上好", "大家好", "早安"],
    "zh-TW": ["你好", "早上好", "大家好", "早安"],
  };
  const greetingWords = GREETING_WORDS[normalizeLang(lang)];
  const NEGATIONS: Record<string, string[]> = {
    en: ["don't ", "dont ", "not ", "n't ", "no "],
    es: ["no ", "nunca ", "jamás ", "jamas "],
    fr: ["ne pas ", "pas ", "non ", "jamais "],
    "pt-BR": ["não ", "nunca "],
    "zh-CN": ["不", "没", "别"],
    "zh-TW": ["不", "沒", "別"],
  };
  const negations = NEGATIONS[normalizeLang(lang)];
  // "I don't agree" or "not true" should never be read as agreement
  const isNegated = (word: string) => negations.some(n => msgLower.includes(n + word) || msgLower.includes(n.trim() + " " + word));

  if (mentionedPlayer) {
    if (accusationWords.some(w => msgLower.includes(w))) {
      return { category: "accusation" as const, targetName: mentionedPlayer.name };
    }
    if (defenseWords.some(w => msgLower.includes(w))) {
      return { category: "defense" as const, targetName: undefined };
    }
    return { category: "response" as const, targetName: mentionedPlayer.name };
  }

  if (msgLower.includes("?") || msgLower.includes("¿")) {
    return { category: "response" as const, targetName: undefined };
  }
  if (accusationWords.some(w => msgLower.includes(w))) {
    // Original threshold was a flat 0.4. More aggressive personalities are
    // more likely to name someone directly instead of staying vague.
    const accuseThreshold = Math.min(0.9, Math.max(0.05, 0.4 / personality.aggression));
    if (alivePlayers.length > 0 && Math.random() > accuseThreshold) {
      const victim = alivePlayers[Math.floor(Math.random() * alivePlayers.length)];
      return { category: "accusation" as const, targetName: victim.name };
    }
    return { category: "suspicion" as const, targetName: undefined };
  }
  if (agreementWords.some(w => msgLower.includes(w)) && !agreementWords.some(w => isNegated(w))) {
    return { category: "agreement" as const, targetName: undefined };
  }
  if (greetingWords.some(w => msgLower.startsWith(w) || msgLower.includes(w))) {
    return { category: "greeting" as const, targetName: undefined };
  }
  if (defenseWords.some(w => msgLower.includes(w))) {
    return { category: "defense" as const, targetName: undefined };
  }

  return { category: "general" as const, targetName: undefined };
}

function buildBotReply(category: keyof typeof BOT_MESSAGES_EN, targetName: string | undefined, botId: number, fallbackPlayers: Player[] = [], lang: string | undefined = "en"): string {
  const line = pickUnique(getBotMessages(lang)[category], botId);
  if (!line.includes("{name}")) return line;
  // Some pools (like "response") mostly don't need a name but have one or two
  // lines that do — if no target was supplied, backfill with a random alive
  // player instead of ever showing the literal "{name}" placeholder.
  const name = targetName || (fallbackPlayers.length > 0
    ? fallbackPlayers[Math.floor(Math.random() * fallbackPlayers.length)].name
    : (({ en: "someone", es: "alguien", fr: "quelqu'un", "pt-BR": "alguém", "zh-CN": "某人", "zh-TW": "某人" } as Record<string, string>)[normalizeLang(lang)]));
  return line.replace("{name}", name);
}

// Feature: Bot personality — a small set of multipliers layered on top of
// the existing chat/behavior probabilities below, not a rewrite of them.
// `undefined` (no personality picked) always resolves to these exact
// multipliers (all 1, matching the original hardcoded constants), so a room
// with no personality set behaves identically to before this feature existed.
type BotPersonality = "chill" | "aggressiveLiar" | "chaotic" | "sharp";

const BOT_PERSONALITY_DEFAULTS = {
  // Multiplies how often a bot decides to speak at all (handleBotActions'
  // `Math.random() > 0.35` and respondToHumanChat's `Math.random() > 0.8`
  // ignore-chance both scale from this).
  talkativeness: 1,
  // Shifts the category-distribution `rand` thresholds toward "accusation"
  // (higher = more accusatory) vs. toward "agreement"/"defense" (lower).
  aggression: 1,
  // When > 1, categories are picked closer to a flat/random distribution
  // instead of following the normal weighted bands — a "chaotic" bot is
  // less predictable turn to turn, not just louder or angrier.
  randomness: 1,
};

const BOT_PERSONALITIES: Record<BotPersonality, typeof BOT_PERSONALITY_DEFAULTS> = {
  chill: { talkativeness: 0.55, aggression: 0.5, randomness: 1 },
  aggressiveLiar: { talkativeness: 1.4, aggression: 1.7, randomness: 1 },
  chaotic: { talkativeness: 1.2, aggression: 1, randomness: 1.8 },
  // Feature: Sharp bot difficulty. Talks a bit more than baseline and
  // leans accusatory (like it's reasoning out loud from evidence), but the
  // real difference is in handleBotActions' voting logic below (bandwagons
  // onto whoever's already accumulating votes instead of picking blind) —
  // randomness is dropped below 1 so its chat category picks stay on the
  // normal weighted bands instead of flattening toward chaotic/unpredictable.
  sharp: { talkativeness: 1.1, aggression: 1.25, randomness: 0.5 },
};

function getBotPersonality(room: any): typeof BOT_PERSONALITY_DEFAULTS {
  const key = (room.settings as any)?.botPersonality as BotPersonality | undefined;
  return key && BOT_PERSONALITIES[key] ? BOT_PERSONALITIES[key] : BOT_PERSONALITY_DEFAULTS;
}

// Replaces the old hardcoded "rand > 0.7 -> accusation, rand > 0.55 ->
// defense, ..." chain with weights so a personality can shift them. The
// base weights below reproduce those exact original band widths, so a room
// with no personality set (all multipliers = 1) picks categories with
// identical odds to before this feature existed.
const BASE_CATEGORY_WEIGHTS: Record<string, number> = {
  accusation: 0.30, defense: 0.15, suspicion: 0.15,
  response: 0.15, agreement: 0.10, general: 0.15,
};

function pickBotChatCategory(personality: typeof BOT_PERSONALITY_DEFAULTS): keyof typeof BOT_MESSAGES_EN {
  const categories = Object.keys(BASE_CATEGORY_WEIGHTS) as (keyof typeof BOT_MESSAGES_EN)[];
  const uniform = 1 / categories.length;
  const blend = Math.min(1, Math.max(0, personality.randomness - 1));

  const weights = categories.map((cat) => {
    let w = BASE_CATEGORY_WEIGHTS[cat];
    // Aggression pushes weight toward accusation and away from the
    // "softer" categories (defense, agreement).
    if (cat === "accusation") w *= personality.aggression;
    else if (cat === "defense" || cat === "agreement") w /= personality.aggression;
    // Randomness flattens the whole distribution toward uniform.
    w = w * (1 - blend) + uniform * blend;
    return Math.max(0.01, w);
  });

  const total = weights.reduce((sum, w) => sum + w, 0);
  let roll = Math.random() * total;
  for (let i = 0; i < categories.length; i++) {
    roll -= weights[i];
    if (roll <= 0) return categories[i];
  }
  return "general";
}

async function respondToHumanChat(roomId: number, humanMessage: string, storage: any) {
  const room = await storage.getRoom(roomId);
  if (!room || room.status === 'lobby' || room.status === 'ended') return;

  const lang: string | undefined = normalizeLang((room.settings as any)?.language);
  const personality = getBotPersonality(room);
  const players = await storage.getPlayersInRoom(roomId);
  const bots = players.filter((p: Player) => p.isBot && p.isAlive);
  if (bots.length === 0) return;

  const msgLower = humanMessage.toLowerCase();

  // If a bot was directly named in the message, that specific bot always replies —
  // being called out shouldn't have a chance of being ignored.
  const calledBot = bots.find((b: Player) => b.name && msgLower.includes(b.name.toLowerCase().split("_")[0].toLowerCase()));
  // A direct question also deserves a guaranteed response — catch both "?" and
  // question-word phrasing without punctuation, like "who is it" or "whats going on".
  const QUESTION_WORDS: Record<string, string[]> = {
    en: ["who ", "who's", "whos ", "what ", "what's", "whats ", "why ", "why's", "how ", "which ", "is it", "are you", "do you", "did you"],
    es: ["quién ", "quien ", "qué ", "que ", "por qué", "por que", "cómo ", "como ", "cuál ", "cual ", "es él", "es ella", "eres tú", "eres tu", "tú crees", "tu crees"],
    fr: ["qui ", "qui est-ce", "quoi ", "que ", "pourquoi", "comment ", "lequel ", "es-tu", "penses-tu", "crois-tu"],
    "pt-BR": ["quem ", "o que ", "por que", "como ", "qual ", "é ele", "é ela", "você é", "você acha"],
    "zh-CN": ["谁", "什么", "为什么", "怎么", "哪个", "是不是", "你是", "你觉得"],
    "zh-TW": ["誰", "什麼", "為什麼", "怎麼", "哪個", "是不是", "你是", "你覺得"],
  };
  const questionWords = QUESTION_WORDS[normalizeLang(lang)];
  const isDirectQuestion = msgLower.includes("?") || msgLower.includes("¿") || questionWords.some(w => msgLower.includes(w));

  // Original threshold was a flat 0.8 (20% chance of staying quiet). More
  // talkative personalities skip that quiet chance less often.
  const ignoreThreshold = 1 - Math.min(0.95, Math.max(0.02, 0.2 / personality.talkativeness));
  if (!calledBot && !isDirectQuestion && Math.random() > ignoreThreshold) return;

  const bot = calledBot || bots[Math.floor(Math.random() * bots.length)];
  const alivePlayers = players.filter((p: Player) => p.isAlive && p.id !== bot.id);

  if (calledBot) {
    const content = buildBotReply("calledOut", undefined, bot.id, alivePlayers, lang);
    await storage.createMessage({ roomId, playerId: bot.id, playerName: bot.name, content });
    return;
  }

  const { category, targetName } = classifyMessage(msgLower, players, bot, alivePlayers, lang, personality);
  let content = buildBotReply(category, targetName, bot.id, alivePlayers, lang);

  // ~45% of the time, open with a direct quote of what the player said —
  // this is what makes the bot feel like it's actually listening.
  if (Math.random() < 0.45 && humanMessage.trim().length > 3) {
    const snippet = extractSnippet(humanMessage);
    const echoPrefixes = getEchoPrefixes(lang);
    const prefix = echoPrefixes[Math.floor(Math.random() * echoPrefixes.length)].replace("{snippet}", snippet);
    content = `${prefix} ${content}`;
  }

  if (content) {
    await storage.createMessage({ roomId, playerId: bot.id, playerName: bot.name, content });
  }
}

// Bug fix: handleBotActions used to post every bot's chat line in one tight
// loop the instant a phase ended, so the chat was already full of bot messages
// the moment the next phase started. This delivers a bot line later instead,
// staggered per bot, and drops it if the room has gone back to the lobby or
// ended in the meantime. (Delay is on top of the ~5s elimination/role overlay.)
const BOT_CHAT_BASE_DELAY_MS = 4000;
const BOT_CHAT_STAGGER_MS = 2200;
const BOT_CHAT_JITTER_MS = 2500;
function postBotMessageLater(roomId: number, storage: any, bot: Player, content: string, slot: number, extra: Record<string, any> = {}) {
  const delay = BOT_CHAT_BASE_DELAY_MS + slot * BOT_CHAT_STAGGER_MS + Math.random() * BOT_CHAT_JITTER_MS;
  setTimeout(async () => {
    try {
      const r = await storage.getRoom(roomId);
      if (!r || r.status === 'lobby' || r.status === 'ended') return;
      await storage.createMessage({ roomId, playerId: bot.id, playerName: bot.name, content, ...extra } as any);
      broadcastState(roomId);
    } catch (err) {
      console.error(`[Room ${roomId}] delayed bot message failed:`, err);
    }
  }, delay);
}

async function handleBotActions(roomId: number, wss: WebSocketServer, storage: any, roomClients: Map<number, Set<string>>, clients: Map<string, WebSocket>, gameActions: Map<number, any>) {
  const room = await storage.getRoom(roomId);
  if (!room || room.status === 'lobby' || room.status === 'ended') return;

  const lang: string | undefined = normalizeLang((room.settings as any)?.language);
  const personality = getBotPersonality(room);
  const isSharp = (room.settings as any)?.botPersonality === 'sharp';
  const players = await storage.getPlayersInRoom(roomId);
  const bots = players.filter((p: Player) => p.isBot && p.isAlive);
  const actions = gameActions.get(roomId) || { votes: new Map(), mafiaKills: new Map(), doctorSaves: new Map(), detectiveChecks: new Map(), guards: new Map(), shots: new Map() };

  let botChatSlot = 0;
  for (const bot of bots) {
    const alivePlayers = players.filter((p: Player) => p.isAlive && p.id !== bot.id);
    if (alivePlayers.length === 0) continue;

    let target;
    const botsAlive = alivePlayers.filter((p: Player) => p.isBot);
    
    if (Math.random() > 0.6 && botsAlive.length > 0) {
      target = botsAlive[Math.floor(Math.random() * botsAlive.length)];
    } else {
      target = alivePlayers[Math.floor(Math.random() * alivePlayers.length)];
    }
    
    if (bot.role === 'mafia') {
      const nonMafiaAlive = alivePlayers.filter((p: Player) => p.role !== 'mafia');
      if (nonMafiaAlive.length > 0) {
        const hint = mafiaChatHints.get(roomId);
        if (hint?.commandTarget && nonMafiaAlive.some((p: Player) => p.id === hint.commandTarget)) {
          target = nonMafiaAlive.find((p: Player) => p.id === hint.commandTarget)!;
        } else {
          const avoiding = hint?.avoidTargets && hint.avoidTargets.size > 0
            ? nonMafiaAlive.filter((p: Player) => !hint.avoidTargets!.has(p.id))
            : nonMafiaAlive;
          const pool = avoiding.length > 0 ? avoiding : nonMafiaAlive;
          const nonMafiaBots = pool.filter((p: Player) => p.isBot);
          if (Math.random() > 0.5 && nonMafiaBots.length > 0) {
            target = nonMafiaBots[Math.floor(Math.random() * nonMafiaBots.length)];
          } else {
            target = pool[Math.floor(Math.random() * pool.length)];
          }
        }
      }
    }

    if (room.phase === 'voting') {
      // Feature: Sharp bot difficulty — instead of the target picked above
      // (random, mafia-aware but otherwise blind to what anyone else is
      // doing), a sharp non-mafia bot bandwagons onto whoever already has
      // the most votes cast so far this phase. Reads as "paying attention
      // to the room" rather than voting in a vacuum. Mafia bots keep their
      // own targeting above regardless of personality — they're already
      // deliberately avoiding/steering votes via mafiaChatHints.
      if (isSharp && bot.role !== 'mafia') {
        const tally = new Map<number, number>();
        actions.votes.forEach((targetId: number) => tally.set(targetId, (tally.get(targetId) || 0) + 1));
        let leaderId = -1;
        let leaderCount = 0;
        tally.forEach((count, id) => {
          if (id === bot.id) return; // never bandwagon onto yourself
          if (count > leaderCount) { leaderCount = count; leaderId = id; }
        });
        if (leaderId !== -1) {
          const leader = alivePlayers.find((p: Player) => p.id === leaderId);
          if (leader) target = leader;
        }
      }
      actions.votes.set(bot.id, target.id);
      const allAlivePlayers = players.filter((p: Player) => p.isAlive);
      if (actions.votes.size === allAlivePlayers.length) {
        return true;
      }
    } else if (room.phase === 'mafia' && bot.role === 'mafia') {
      actions.mafiaKills.set(bot.id, target.id);
    } else if (room.phase === 'doctor' && bot.role === 'doctor') {
      actions.doctorSaves.set(bot.id, target.id);
    } else if (room.phase === 'bodyguard' && bot.role === 'bodyguard') {
      actions.guards.set(bot.id, target.id); // target already excludes bot itself
    } else if (room.phase === 'vigilante' && bot.role === 'vigilante') {
      const bulletsLeft = vigilanteBullets.get(roomId)?.get(bot.id) ?? 0;
      // Bots are conservative with their 2 bullets — only shoot about a third of the time.
      if (bulletsLeft > 0 && Math.random() > 0.65) {
        actions.shots.set(bot.id, target.id);
        const bulletsMap = vigilanteBullets.get(roomId) || new Map<number, number>();
        bulletsMap.set(bot.id, bulletsLeft - 1);
        vigilanteBullets.set(roomId, bulletsMap);
      }
    }

    // Original threshold was a flat 0.35 (65% chance of speaking each turn).
    // More talkative personalities speak more often; chill bots speak less.
    const speakChance = Math.min(0.98, Math.max(0.05, 0.65 * personality.talkativeness));
    if (Math.random() < speakChance) {
      let content = "";

      const recentMessages = await storage.getMessagesByRoom(roomId);
      const lastHumanMsg = recentMessages?.filter((m: any) => m.playerId !== 0 && !players.find((p: Player) => p.id === m.playerId && p.isBot))?.pop();

      if (lastHumanMsg && Math.random() > 0.45) {
        const msgText = lastHumanMsg.content.toLowerCase();
        const calledBot = msgText.includes(bot.name.toLowerCase().split("_")[0].toLowerCase());
        if (calledBot) {
          content = buildBotReply("calledOut", undefined, bot.id, alivePlayers, lang);
        } else {
          const { category, targetName } = classifyMessage(msgText, players, bot, alivePlayers, lang, personality);
          content = buildBotReply(category, targetName, bot.id, alivePlayers, lang);
        }
      } else {
        const category = pickBotChatCategory(personality);
        if (category === "accusation" && alivePlayers.length > 0) {
          const victim = alivePlayers[Math.floor(Math.random() * alivePlayers.length)];
          content = buildBotReply("accusation", victim.name, bot.id, alivePlayers, lang);
        } else {
          content = buildBotReply(category, undefined, bot.id, alivePlayers, lang);
        }
      }
      if (content) {
        postBotMessageLater(roomId, storage, bot, content, botChatSlot++);
      }
    }
  }
  // Dead bots don't have any night/day actions left, but shouldn't just go
  // silent in the graveyard — give them a small chance each phase to post a
  // bit of flavor chatter there, same as living bots do in the main chat.
  const deadBots = players.filter((p: Player) => p.isBot && !p.isAlive);
  for (const bot of deadBots) {
    if (Math.random() > 0.75) {
      const GRAVEYARD_POOLS: Record<string, string[]> = { en: GRAVEYARD_BOT_LINES_EN, es: GRAVEYARD_BOT_LINES_ES, fr: GRAVEYARD_BOT_LINES_FR, "pt-BR": GRAVEYARD_BOT_LINES_PT_BR, "zh-CN": GRAVEYARD_BOT_LINES_ZH_CN, "zh-TW": GRAVEYARD_BOT_LINES_ZH_TW };
      const lines = GRAVEYARD_POOLS[normalizeLang(lang)];
      const content = lines[Math.floor(Math.random() * lines.length)];
      postBotMessageLater(roomId, storage, bot, content, botChatSlot++, { isSpectator: true });
    }
  }

  gameActions.set(roomId, actions);
  return false;
}

// Bots used to only ever decide on a target inside handleBotActions, which
// only runs once — right when a phase's timer fully expires (or a human's
// action happens to trigger an early-advance check for that same phase).
// If no human held that phase's role, bots effectively never acted until
// the whole phase duration ran out, making every such phase feel stalled.
// This schedules bots to commit to a decision shortly after a phase starts
// instead, then reuses the same "everyone acted -> advance early" check the
// human action handlers already use.
// Feature: fast bot voting once every real player's vote is already in (or
// there are no real alive players left to wait on at all — the human(s)
// already got eliminated and only bots remain). Bots used to pick a random
// moment anywhere across roughly the back 3/4 of the full phase duration
// (see scheduleBotQuickActions above) — reasonable while a real player
// might still be deciding, but once every real vote is already in, there's
// nothing left to wait for, and it just made dead/spectating players stare
// at an empty vote tally for up to ~30s. This always resolves a fixed 2
// seconds later — never instant, never a long random wait.
async function scheduleFastVoteResolution(roomId: number, wss: WebSocketServer, storage: any, roomClients: Map<number, Set<string>>, clients: Map<string, WebSocket>, gameActions: Map<number, any>) {
  const room = await storage.getRoom(roomId);
  if (!room || room.status !== 'day' || room.phase !== 'voting') return;
  const turnAtSchedule = room.turn;

  setTimeout(async () => {
    const freshRoom = await storage.getRoom(roomId);
    if (!freshRoom || freshRoom.status !== 'day' || freshRoom.phase !== 'voting' || freshRoom.turn !== turnAtSchedule) return;

    const players = await storage.getPlayersInRoom(roomId);
    const actions = gameActions.get(roomId) || { votes: new Map(), mafiaKills: new Map(), doctorSaves: new Map(), detectiveChecks: new Map(), guards: new Map(), shots: new Map() };
    const bots = players.filter((p: Player) => p.isBot && p.isAlive && !actions.votes.has(p.id));
    for (const bot of bots) {
      const eligibleTargets = players.filter((p: Player) => p.isAlive && p.id !== bot.id);
      if (eligibleTargets.length > 0) {
        const botTarget = eligibleTargets[Math.floor(Math.random() * eligibleTargets.length)];
        actions.votes.set(bot.id, botTarget.id);
      }
    }
    gameActions.set(roomId, actions);
    await broadcastState(roomId);

    const allAlivePlayers = players.filter((p: Player) => p.isAlive);
    if (actions.votes.size >= allAlivePlayers.length) {
      if (phaseTimers.has(roomId)) { clearTimeout(phaseTimers.get(roomId)); phaseTimers.delete(roomId); }
      await advancePhase(roomId, wss, storage, roomClients, clients, gameActions);
    }
  }, 2000);
}

const BOT_NIGHT_MIN_DELAY_MS = 4000;
async function scheduleBotQuickActions(roomId: number, wss: WebSocketServer, storage: any, roomClients: Map<number, Set<string>>, clients: Map<string, WebSocket>, gameActions: Map<number, any>) {
  const snapshotRoom = await storage.getRoom(roomId);
  if (!snapshotRoom || snapshotRoom.status === 'ended' || snapshotRoom.status === 'lobby') return;
  const phaseAtSchedule = snapshotRoom.phase;
  const statusAtSchedule = snapshotRoom.status;

  if (statusAtSchedule === 'night' && phaseAtSchedule === 'mafia') {
    // Fresh mafia phase — any "you select X" / "I pick X" from a previous
    // night shouldn't carry over.
    mafiaChatHints.delete(roomId);
  }

  // Bug fix: when every real player is already eliminated and only bots
  // remain in the voting phase, there's no real vote left to wait for at
  // all — the normal random delay below (scaled to look natural while a
  // real player might still be deciding) just made anyone spectating watch
  // an empty vote tally for up to ~30s for no reason. Skip straight to the
  // same fixed 2-second resolution used once every real vote is in.
  if (statusAtSchedule === 'day' && phaseAtSchedule === 'voting') {
    const realAlivePlayers = (await storage.getPlayersInRoom(roomId)).filter((p: Player) => p.isAlive && !p.isBot);
    if (realAlivePlayers.length === 0) {
      void scheduleFastVoteResolution(roomId, wss, storage, roomClients, clients, gameActions);
      return;
    }
  }

  // Delay scales with the phase's actual configured duration instead of a
  // fixed few seconds — a bot deciding in ~0.5-1.2s on a 15-20s night phase
  // made it look like the phase was skipped entirely (especially with the
  // tutorial overlay covering the screen while attention is elsewhere).
  // Now it's a random point from 1s in, up to just before the phase's own
  // timer would forcibly advance it anyway, so it always reads as "the
  // bots took their time" regardless of role or configured length, and a
  // lone real player in a short-duration role no longer gives themselves
  // away just by taking longer than a hardcoded 3-4s bot delay would.
  const scheduleSettings = (snapshotRoom.settings as any) || {};
  let phaseDurationMs: number;
  if (statusAtSchedule === 'night') {
    phaseDurationMs = getNightPhaseDuration(phaseAtSchedule, scheduleSettings);
  } else if (statusAtSchedule === 'day' && phaseAtSchedule === 'discussion') {
    const discussionSettingSeconds = scheduleSettings.discussionDuration ?? scheduleSettings.phaseDuration;
    phaseDurationMs = Math.max((discussionSettingSeconds * 1000) || PHASE_DURATION, 10000);
  } else if (statusAtSchedule === 'day' && phaseAtSchedule === 'voting') {
    phaseDurationMs = Math.max((scheduleSettings.phaseDuration * 1000) || PHASE_DURATION, 5000);
  } else {
    phaseDurationMs = PHASE_DURATION;
  }
  // Leave real buffer before the phase's own timer would forcibly advance
  // it — a flat 500ms was too tight once delay could scale up toward the
  // full duration: staggered bots landing near that edge could get cut off
  // by the hard timeout before their action actually registered, which
  // under server load showed up as incomplete vote tallies (fewer voters
  // than actually should have voted). Scale the buffer with the phase
  // length instead of using a fixed amount.
  //
  // Bug fix: bots used to act as little as 1s after this function ran — but
  // after a vote-out (or the first night's role reveal) the phase's visible
  // clock doesn't start until the 5s elimination overlay clears
  // (lastUpdated is pushed into the future). So a bot-only Mafia phase could
  // finish "a second later", the instant the overlay closed, with no timer
  // ever shown. The delay now starts counting from when the clock really
  // starts, and night actions wait at least ~4s (or 40% of a very short
  // phase) so the countdown is always visible before anything happens.
  const clockStartsInMs = Math.max(0, (snapshotRoom.lastUpdated ? new Date(snapshotRoom.lastUpdated as any).getTime() : 0) - Date.now());
  const minDelayMs = statusAtSchedule === 'night' ? Math.min(BOT_NIGHT_MIN_DELAY_MS, phaseDurationMs * 0.4) : 1000;
  const maxDelay = Math.max(minDelayMs + 1000, phaseDurationMs - Math.max(2500, phaseDurationMs * 0.25));
  const delay = clockStartsInMs + minDelayMs + Math.random() * (maxDelay - minDelayMs);
  setTimeout(async () => {
    const room = await storage.getRoom(roomId);
    // Bail out if the phase already moved on for any other reason (a human
    // resolved it, the game ended, etc.) — nothing to do here anymore.
    if (!room || room.phase !== phaseAtSchedule || room.status !== statusAtSchedule || room.status === 'ended') return;

    const players = await storage.getPlayersInRoom(roomId);
    const bots = players.filter((p: Player) => p.isBot && p.isAlive);
    if (bots.length === 0) return;
    const actions = gameActions.get(roomId) || { votes: new Map(), mafiaKills: new Map(), doctorSaves: new Map(), detectiveChecks: new Map(), guards: new Map(), shots: new Map() };

    const pickTarget = (pool: Player[]) => {
      const botsInPool = pool.filter((p) => p.isBot);
      if (Math.random() > 0.6 && botsInPool.length > 0) return botsInPool[Math.floor(Math.random() * botsInPool.length)];
      return pool[Math.floor(Math.random() * pool.length)];
    };

    let changed = false;
    for (const bot of bots) {
      const alivePlayers = players.filter((p: Player) => p.isAlive && p.id !== bot.id);
      if (alivePlayers.length === 0) continue;

      if (room.status === 'day' && room.phase === 'voting' && !actions.votes.has(bot.id)) {
        actions.votes.set(bot.id, pickTarget(alivePlayers).id);
        changed = true;
      } else if (room.status === 'night' && room.phase === 'mafia' && bot.role === 'mafia' && !actions.mafiaKills.has(bot.id)) {
        const nonMafiaAlive = alivePlayers.filter((p: Player) => p.role !== 'mafia');
        if (nonMafiaAlive.length > 0) {
          const hint = mafiaChatHints.get(roomId);
          if (hint?.commandTarget && nonMafiaAlive.some((p: Player) => p.id === hint.commandTarget)) {
            actions.mafiaKills.set(bot.id, hint.commandTarget);
          } else {
            const avoiding = hint?.avoidTargets && hint.avoidTargets.size > 0
              ? nonMafiaAlive.filter((p: Player) => !hint.avoidTargets!.has(p.id))
              : nonMafiaAlive;
            actions.mafiaKills.set(bot.id, pickTarget(avoiding.length > 0 ? avoiding : nonMafiaAlive).id);
          }
          changed = true;
        }
      } else if (room.status === 'night' && room.phase === 'doctor' && bot.role === 'doctor' && !actions.doctorSaves.has(bot.id)) {
        actions.doctorSaves.set(bot.id, pickTarget(alivePlayers).id);
        changed = true;
      } else if (room.status === 'night' && room.phase === 'bodyguard' && bot.role === 'bodyguard' && !actions.guards.has(bot.id)) {
        actions.guards.set(bot.id, pickTarget(alivePlayers).id);
        changed = true;
      } else if (room.status === 'night' && room.phase === 'vigilante' && bot.role === 'vigilante' && !actions.shots.has(bot.id)) {
        const bulletsLeft = vigilanteBullets.get(roomId)?.get(bot.id) ?? 0;
        if (bulletsLeft > 0 && Math.random() > 0.65) {
          actions.shots.set(bot.id, pickTarget(alivePlayers).id);
          const bulletsMap = vigilanteBullets.get(roomId) || new Map<number, number>();
          bulletsMap.set(bot.id, bulletsLeft - 1);
          vigilanteBullets.set(roomId, bulletsMap);
        } else {
          // Chose not to shoot this phase — still mark as "acted" (with an
          // unreachable target id) so the early-advance check below doesn't
          // wait forever on a bot that isn't going to do anything tonight.
          actions.shots.set(bot.id, -1);
        }
        changed = true;
      } else if (room.status === 'night' && room.phase === 'detective' && bot.role === 'detective' && !actions.detectiveChecks.has(bot.id)) {
        actions.detectiveChecks.set(bot.id, pickTarget(alivePlayers).id);
        changed = true;
      }
    }

    if (!changed) return;
    gameActions.set(roomId, actions);
    broadcastState(roomId);

    // Same "has everyone with this role acted" check the human action
    // handlers already use to advance early instead of waiting for the timer.
    let allActed = false;
    if (room.status === 'day' && room.phase === 'voting') {
      const allAlivePlayers = players.filter((p: Player) => p.isAlive);
      allActed = actions.votes.size === allAlivePlayers.length;
    } else if (room.status === 'night') {
      const roleActionMaps: Record<string, Map<number, number>> = {
        mafia: actions.mafiaKills,
        doctor: actions.doctorSaves,
        bodyguard: actions.guards,
        vigilante: actions.shots,
        detective: actions.detectiveChecks,
      };
      const actionMap = roleActionMaps[room.phase];
      if (actionMap) allActed = haveAllRoleHoldersActed(players, room.phase, actionMap);
    }

    if (allActed) {
      // room.lastUpdated is pushed into the future by revealDelayMs on the
      // first night (and after eliminations) to hold the phase behind the
      // role-reveal / elimination overlay. Advancing early here would race
      // straight past that overlay — so if we're still inside that window,
      // wait it out instead of cutting it short. The regular phaseTimer
      // already accounts for this (duration + revealDelayMs), so this only
      // ever adds a short remaining wait, never skips ahead of it.
      const readyAt = room.lastUpdated ? new Date(room.lastUpdated).getTime() : 0;
      const msRemaining = readyAt - Date.now();
      if (msRemaining > 0) {
        setTimeout(async () => {
          if (phaseTimers.has(roomId)) { clearTimeout(phaseTimers.get(roomId)); phaseTimers.delete(roomId); }
          await advancePhase(roomId, wss, storage, roomClients, clients, gameActions);
        }, msRemaining);
      } else {
        if (phaseTimers.has(roomId)) { clearTimeout(phaseTimers.get(roomId)); phaseTimers.delete(roomId); }
        await advancePhase(roomId, wss, storage, roomClients, clients, gameActions);
      }
    }
  }, delay);
}

// Persists the game chronicle (votes, nights, and this final result) onto every
// player's row so the end screen can show what actually happened, and updates
// win/loss stats. Must be called on every path that can end the game — a couple
// of "shortcut" paths used to skip this, which is why the end screen sometimes
// looked blank/incomplete.
// Adds credits to a user's server-side balance and returns the new total.
// This is the one authoritative wallet all four reward systems pay into.
async function addAccountCredits(supabaseUserId: string, amount: number): Promise<number> {
  const client = await pool.connect();
  try {
    const result = await client.query(
      `INSERT INTO account_credits (supabase_user_id, credits) VALUES ($1, $2)
       ON CONFLICT (supabase_user_id) DO UPDATE SET credits = account_credits.credits + $2
       RETURNING credits`,
      [supabaseUserId, amount]
    );
    return result.rows[0].credits;
  } finally {
    client.release();
  }
}

const REFERRAL_CREDITS = 25;
// A referred account needs this many games with real participation (at least
// one chat message AND one vote) before its referral can pay out.
const REFERRAL_MIN_ACTIVE_GAMES = 2;

// Called once per game per signed-in player. Records whether they actually
// participated (vs. sitting AFK the whole game) and whether anyone flagged
// them as AFK, onto their persistent account record.
async function updateAccountActivity(supabaseUserId: string, hadRealActivity: boolean, afkIncident: boolean): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(
      `INSERT INTO account_activity (supabase_user_id, games_completed, games_with_activity, afk_reports)
       VALUES ($1, 1, $2, $3)
       ON CONFLICT (supabase_user_id) DO UPDATE SET
         games_completed = account_activity.games_completed + 1,
         games_with_activity = account_activity.games_with_activity + $2,
         afk_reports = account_activity.afk_reports + $3`,
      [supabaseUserId, hadRealActivity ? 1 : 0, afkIncident ? 1 : 0]
    );
  } finally {
    client.release();
  }
}

// Checks whether a pending referral claim for this (newly-referred) account
// can now be resolved, and pays out both sides if so. Safe to call after
// every game — it's a no-op unless there's a pending claim for this account.
async function tryResolveReferralClaim(referredUserId: string): Promise<void> {
  const client = await pool.connect();
  try {
    const claimResult = await client.query(
      `SELECT id, referrer_user_id, signup_ip, signup_device_id, status FROM referral_claims WHERE referred_user_id = $1`,
      [referredUserId]
    );
    const claim = claimResult.rows[0];
    if (!claim || claim.status !== 'pending') return;

    const activityResult = await client.query(
      `SELECT games_with_activity, afk_reports FROM account_activity WHERE supabase_user_id = $1`,
      [referredUserId]
    );
    const activity = activityResult.rows[0] || { games_with_activity: 0, afk_reports: 0 };

    if (activity.afk_reports > 0) {
      await client.query(`UPDATE referral_claims SET status = 'flagged', resolved_at = now() WHERE id = $1`, [claim.id]);
      return;
    }
    if (activity.games_with_activity < REFERRAL_MIN_ACTIVE_GAMES) {
      return; // not enough real activity yet — check again after their next game
    }

    // Same-IP or same-device as the referrer strongly suggests one person
    // referring themselves for free credits — deny instead of paying out.
    const linkResult = await client.query(
      `SELECT signup_ip, signup_device_id FROM referral_links WHERE supabase_user_id = $1`,
      [claim.referrer_user_id]
    );
    const referrerLink = linkResult.rows[0];
    const sameIp = referrerLink?.signup_ip && claim.signup_ip && referrerLink.signup_ip === claim.signup_ip;
    const sameDevice = referrerLink?.signup_device_id && claim.signup_device_id && referrerLink.signup_device_id === claim.signup_device_id;
    if (sameIp || sameDevice) {
      await client.query(`UPDATE referral_claims SET status = 'denied', resolved_at = now() WHERE id = $1`, [claim.id]);
      return;
    }

    // Security fix: this UPDATE used to run unconditionally after the
    // SELECT above already confirmed status === 'pending' — but two games
    // finishing near-simultaneously for the same referred account (trivial
    // to trigger: join two rooms, finish both around the same time) could
    // both pass that earlier read before either had written anything,
    // then both reach here and both pay out REFERRAL_CREDITS twice over.
    // Making the UPDATE itself conditional on status still being 'pending'
    // closes the window — Postgres serializes concurrent UPDATEs to the
    // same row, so only one of the two racing calls can ever match and
    // return a row; the other gets 0 rows back and skips the payout below.
    const approveResult = await client.query(
      `UPDATE referral_claims SET status = 'approved', resolved_at = now() WHERE id = $1 AND status = 'pending' RETURNING id`,
      [claim.id]
    );
    if ((approveResult.rowCount ?? 0) === 0) return; // another concurrent call already resolved this claim
    await addAccountCredits(claim.referrer_user_id, REFERRAL_CREDITS);
    await addAccountCredits(referredUserId, REFERRAL_CREDITS);
  } catch (err: any) {
    console.error("tryResolveReferralClaim error:", err.message);
  } finally {
    client.release();
  }
}

// Feature: MVP badge. Deliberately a simple, transparent, always-computable
// rule rather than a fine-grained action-correctness score — the chronicle
// (`history`) only records display-friendly event summaries (names, not
// actor ids for every action), so a rigorous "who played best" score isn't
// reliably derivable from it. Instead: if the jester won, the jester IS the
// MVP (their entire win condition is "get voted out", so there's no other
// candidate). Otherwise, MVP is the surviving player on the winning side
// whose role is generally the most impactful/rare, using a fixed priority
// order — not a popularity vote (that's Crowd Favorite, a separate,
// spectator-driven stat) and not a claim about actual in-game skill.
const MVP_ROLE_PRIORITY = ["mafia", "detective", "bodyguard", "vigilante", "mayor", "doctor", "civilian"];
function computeMvp(playersInRoom: Player[], winner: 'civilians' | 'mafia' | 'jester'): { id: number; name: string; avatar: string | null; role: string | null } | null {
  if (winner === 'jester') {
    const jester = playersInRoom.find((p) => p.role === 'jester');
    return jester ? { id: jester.id, name: jester.name, avatar: jester.avatar, role: jester.role } : null;
  }
  const winningRoles = winner === 'mafia' ? ['mafia'] : ['detective', 'doctor', 'civilian', 'bodyguard', 'vigilante', 'mayor'];
  let survivors = playersInRoom.filter((p) => p.isAlive && p.role && winningRoles.includes(p.role));
  // Fallback for the edge case where everyone on the winning side died in
  // the same resolution the win was detected in — still pick someone from
  // that side rather than showing no MVP at all.
  if (survivors.length === 0) survivors = playersInRoom.filter((p) => p.role && winningRoles.includes(p.role));
  if (survivors.length === 0) return null;
  survivors.sort((a, b) => MVP_ROLE_PRIORITY.indexOf(a.role || 'civilian') - MVP_ROLE_PRIORITY.indexOf(b.role || 'civilian') || a.id - b.id);
  const mvp = survivors[0];
  return { id: mvp.id, name: mvp.name, avatar: mvp.avatar, role: mvp.role };
}

async function finalizeGameEnd(roomId: number, storage: any, winner: 'civilians' | 'mafia' | 'jester', gameActionsMap: Map<number, any>) {
  const history = gameHistory.get(roomId) || [];
  const playersInRoom = await storage.getPlayersInRoom(roomId);

  // A vigilante who shot an innocent normally dies of guilt the following
  // night. If the game ends before that next night happens, that pending
  // guilt death would otherwise be silently discarded — resolve it now so
  // it still shows up in the chronicle and final roles.
  const pendingGuiltId = vigilanteGuiltPending.get(roomId);
  if (pendingGuiltId) {
    const guiltyVigi = playersInRoom.find((p: Player) => p.id === pendingGuiltId);
    if (guiltyVigi && guiltyVigi.isAlive) {
      await storage.updatePlayer(guiltyVigi.id, { isAlive: false });
      guiltyVigi.isAlive = false;
      history.push({ type: 'guilt_death', target: guiltyVigi.name, role: 'vigilante' });
    }
    vigilanteGuiltPending.delete(roomId);
  }

  // Feature: Crowd Favorite — tally spectator/ghost votes cast during this
  // match. Ties broken by "first to reach the top count" (good enough for a
  // cosmetic, non-competitive stat); no votes at all just omits the field.
  let crowdFavorite: { id: number; name: string; avatar: string | null; votes: number } | undefined;
  const favoriteVotes = crowdFavoriteVotes.get(roomId);
  if (favoriteVotes && favoriteVotes.size > 0) {
    const tally = new Map<number, number>();
    favoriteVotes.forEach((targetId) => tally.set(targetId, (tally.get(targetId) || 0) + 1));
    let topId = -1;
    let topCount = 0;
    tally.forEach((count, id) => { if (count > topCount) { topCount = count; topId = id; } });
    const favoritePlayer = playersInRoom.find((p: Player) => p.id === topId);
    if (favoritePlayer) {
      crowdFavorite = { id: favoritePlayer.id, name: favoritePlayer.name, avatar: favoritePlayer.avatar, votes: topCount };
    }
  }
  crowdFavoriteVotes.delete(roomId);

  const mvp = computeMvp(playersInRoom, winner);

  history.push({
    type: 'game_end',
    winner,
    // This snapshot is frozen at the moment the game ends and copied onto
    // every participating player's row below. It is the single source of
    // truth for "who was in this match" — anyone who joins the room after
    // this point is never added to it, so late joiners can't appear in
    // (or desync) the Final Roles Revealed screen. Include everything the
    // client needs (avatar/isAlive/id) so it never has to fall back to the
    // live, mutable players list to render this screen.
    roles: playersInRoom.map((p: Player) => ({ id: p.id, name: p.name, role: p.role, avatar: p.avatar, isAlive: p.isAlive })),
    crowdFavorite,
    mvp,
  });
  gameHistory.set(roomId, history);

  // Feature: MVP badge. Lifetime counter, incremented once per finished
  // game — best-effort, same as the recap write below; a failure here
  // shouldn't stop the game from actually ending.
  if (mvp) {
    try {
      const mvpPlayer = playersInRoom.find((p: Player) => p.id === mvp.id);
      await storage.updatePlayer(mvp.id, { mvpCount: (mvpPlayer?.mvpCount || 0) + 1 });
    } catch (err) {
      console.error("mvpCount update error:", err);
    }
  }

  // Feature: Game history + share. A permanent recap row, separate from the
  // gameHistory column below (which gets overwritten every time a new game
  // ends in this same room). Best-effort: a failure here shouldn't stop the
  // game from actually ending or wins/losses from being recorded.
  try {
    const room = await storage.getRoom(roomId);
    if (room) {
      await storage.createGameRecap({
        roomCode: room.code,
        roomName: (room.settings as any)?.roomName || null,
        winner,
        roles: playersInRoom.map((p: Player) => ({ id: p.id, name: p.name, role: p.role, avatar: p.avatar, isAlive: p.isAlive })),
        chronicle: history,
        crowdFavorite: crowdFavorite || null,
        mvp: mvp || null,
        participantSupabaseUserIds: Array.from(new Set(playersInRoom.filter((p: Player) => p.supabaseUserId).map((p: Player) => p.supabaseUserId as string))),
      });
    }
  } catch (err) {
    console.error("createGameRecap error:", err);
  }

  for (const p of playersInRoom) {
    const isWinner = winner === 'jester' ? p.role === 'jester' :
      winner === 'civilians' ? p.role !== 'mafia' :
      winner === 'mafia' ? p.role === 'mafia' : false;

    // Feature: Per-role stats. p.role is always set by the time a game
    // reaches finalizeGameEnd (roles are assigned at game start and never
    // cleared mid-game), so every participant here has a role to attribute
    // this result to. Existing rows without a roleStats entry yet just
    // start from { wins: 0, gamesPlayed: 0 } for that role, same shape as
    // a brand-new player's first game in that role.
    const currentRoleStats = (p.roleStats as Record<string, { wins: number; gamesPlayed: number }>) || {};
    const role = p.role || 'unknown';
    const existing = currentRoleStats[role] || { wins: 0, gamesPlayed: 0 };
    const newRoleStats = {
      ...currentRoleStats,
      [role]: {
        gamesPlayed: existing.gamesPlayed + 1,
        wins: existing.wins + (isWinner ? 1 : 0),
      },
    };

    await storage.updatePlayer(p.id, {
      gameHistory: history,
      gamesPlayed: (p.gamesPlayed || 0) + 1,
      wins: (p.wins || 0) + (isWinner ? 1 : 0),
      roleStats: newRoleStats,
    });
  }

  // Referral fraud prevention: update each signed-in player's account activity
  // record and, if they have a pending referral, see whether it can now be
  // resolved. Guest/bot players (no supabaseUserId) are skipped — they're not
  // tied to any account and can't be part of a referral either way.
  try {
    const activity = gameActivity.get(roomId);
    const roomAfk = afkReports.get(roomId);
    for (const p of playersInRoom) {
      if (!p.supabaseUserId || p.isBot) continue;
      const a = activity?.get(p.id);
      const hadRealActivity = !!a && a.messages > 0 && a.votes > 0;
      const afkIncident = (roomAfk?.get(p.id)?.size || 0) >= 2;
      await updateAccountActivity(p.supabaseUserId, hadRealActivity, afkIncident);
      await tryResolveReferralClaim(p.supabaseUserId);
    }
  } catch (err) {
    console.error("Referral activity tracking error:", err);
  }
  gameActivity.delete(roomId);
  afkReports.delete(roomId);
  vigilanteBullets.delete(roomId);
  mayorRevealed.delete(roomId);
  vigilanteGuiltPending.delete(roomId);

  if (phaseTimers.has(roomId)) { clearTimeout(phaseTimers.get(roomId)); phaseTimers.delete(roomId); }
  gameActionsMap.delete(roomId);
}

// Any thrown error inside the phase-transition logic below used to become an
// unhandled promise rejection (it's invoked from a bare `setTimeout(() =>
// advancePhase(...))` with no .catch() anywhere). On Node's default
// unhandled-rejection behavior that crashes the whole process — which wipes
// every in-memory game/timer Map on restart and leaves whichever room hit
// the edge case permanently stuck (its phaseTimers entry gone, nothing left
// to ever call advancePhase for it again) until it's manually reloaded,
// which doesn't actually unstick anything server-side. Wrap + retry instead.
async function advancePhase(roomId: number, wss: WebSocketServer, storage: any, roomClients: Map<number, Set<string>>, clients: Map<string, WebSocket>, gameActions: Map<number, any>) {
  try {
    await advancePhaseInner(roomId, wss, storage, roomClients, clients, gameActions);
  } catch (err) {
    console.error(`[Room ${roomId}] advancePhase threw — retrying in 3s instead of leaving the room stuck:`, err);
    const retryTimer = setTimeout(() => advancePhase(roomId, wss, storage, roomClients, clients, gameActions), 3000);
    phaseTimers.set(roomId, retryTimer);
  }
}

async function advancePhaseInner(roomId: number, wss: WebSocketServer, storage: any, roomClients: Map<number, Set<string>>, clients: Map<string, WebSocket>, gameActions: Map<number, any>) {
  // Whenever a player is actually eliminated in this call, the client shows a
  // ~5s elimination overlay that blocks interaction. Delay the next phase's
  // lastUpdated (and its timer) by that same amount so the overlay doesn't
  // quietly eat into the next phase's real time, same fix as the role reveal.
  let revealDelayMs = 0;
  const shouldAdvanceImmediately = await handleBotActions(roomId, wss, storage, roomClients, clients, gameActions);
  if (shouldAdvanceImmediately) {
    const room = await storage.getRoom(roomId);
    if (room?.phase === 'voting') {
      const actions = gameActions.get(roomId) || { votes: new Map() };
      const players = await storage.getPlayersInRoom(roomId);
      const voteCounts = new Map<number, number>();
      const voteResults: { voterName: string, targetName: string }[] = [];
      
      actions.votes.forEach((targetId: number, voterId: number) => {
        const voter = players.find((p: Player) => p.id === voterId);
        // A revealed Mayor's vote counts double.
        const voteWeight = voter && mayorRevealed.get(roomId)?.has(voter.id) ? 2 : 1;
        voteCounts.set(targetId, (voteCounts.get(targetId) || 0) + voteWeight);
        const target = players.find((p: Player) => p.id === targetId);
        if (voter && target) {
          voteResults.push({ voterName: voter.name, targetName: target.name });
        }
      });
      
      if (voteResults.length > 0 && (room.settings as any).showVoteResults === true) {
        const lang: string = normalizeLang((room.settings as any)?.language);
        let voteSummary = sysMsg("votingResultsHeader", lang);
        voteResults.forEach(res => { voteSummary += sysMsg("votedForLine", lang, { voter: res.voterName, target: res.targetName }); });
        await storage.createMessage({ roomId, playerId: 0, playerName: sysName(lang), content: voteSummary });
      }
      
      const voteHistoryEntry: any = { type: 'vote', turn: room.turn, results: voteResults, eliminated: null };
      if (voteResults.length > 0) {
        const history = gameHistory.get(roomId) || [];
        history.push(voteHistoryEntry);
        gameHistory.set(roomId, history);
      }
      
      let topTargetId = resolveVoteOutcome(roomId, voteCounts, actions.votes, players);
      let maxVotes = topTargetId !== -1 ? (voteCounts.get(topTargetId) || 0) : 0;

      let gameEnded = false;
      if (topTargetId !== -1) {
        const victim = players.find((p: Player) => p.id === topTargetId);
        if (victim) {
          await storage.updatePlayer(topTargetId, { isAlive: false });
          voteHistoryEntry.eliminated = {
            name: victim.name,
            // Bug fix: this always sent the real role regardless of the
            // room's showRoleReveal setting — the live elimination overlay
            // (see the client) already correctly hid the role badge when
            // this setting is off, but the Game Chronicle / end-screen
            // history list read this same field directly and always showed
            // it anyway, since nothing here ever masked it. 'unknown' is
            // the same sentinel already used elsewhere in this file
            // (see the player-list role masking below) for a hidden role.
            role: (room.settings as any)?.showRoleReveal !== false ? (victim.role || "civilian") : "unknown",
          };
          const revealLang = normalizeLang((room.settings as any)?.language);
          await storage.createMessage({ roomId, playerId: 0, playerName: sysName(revealLang), content: buildRoleRevealSentence(victim.name, victim.role || "civilian", players, revealLang, "voted", (room.settings as any)?.showRoleReveal !== false) });
          recordDeathStory(roomId, victim.id, getRandomDeathStory(victim.name, revealLang));
          revealDelayMs = ELIMINATION_REVEAL_MS; // overlay always shows for 5s regardless of showRoleReveal — that setting only hides the role text inside it

          if (victim.role === 'jester') {
            // Classic Jester rule: getting voted out ends the game
            // immediately — but the actual status flip is delayed below so
            // players get to see the elimination reveal overlay first,
            // instead of jumping straight to the end screen.
            const revealLang2 = revealLang;
            const victimName = victim.name;
            gameEnded = true;
            setTimeout(async () => {
              await storage.updateRoom(roomId, { status: 'ended' });
              await storage.createMessage({ roomId, playerId: 0, playerName: sysName(revealLang2), content: sysMsg("jesterWinsBody", revealLang2, { name: victimName }) });
              await finalizeGameEnd(roomId, storage, 'jester', gameActions);
              broadcastState(roomId);
            }, revealDelayMs);
          } else {
            const remainingPlayers = await storage.getPlayersInRoom(roomId);
            const remainingMafia = remainingPlayers.filter((p: Player) => p.role === 'mafia' && p.isAlive);
            const remainingInnocents = remainingPlayers.filter((p: Player) => p.role !== 'mafia' && p.isAlive);
            if (remainingMafia.length === 0) {
              const revealLang2 = revealLang;
              gameEnded = true;
              setTimeout(async () => {
                await storage.updateRoom(roomId, { status: 'ended' });
                await storage.createMessage({ roomId, playerId: 0, playerName: sysName(revealLang2), content: sysMsg("mafiaEliminatedCiviliansWin", revealLang2) });
                await finalizeGameEnd(roomId, storage, 'civilians', gameActions);
                broadcastState(roomId);
              }, revealDelayMs);
            } else if (remainingMafia.length >= remainingInnocents.length) {
              const revealLang2 = revealLang;
              gameEnded = true;
              setTimeout(async () => {
                await storage.updateRoom(roomId, { status: 'ended' });
                await storage.createMessage({ roomId, playerId: 0, playerName: sysName(revealLang2), content: sysMsg("mafiaTookOverMafiaWins", revealLang2) });
                await finalizeGameEnd(roomId, storage, 'mafia', gameActions);
                broadcastState(roomId);
              }, revealDelayMs);
            }
          }
        }
      } else {
        const noVoteLang: string = normalizeLang((room.settings as any)?.language);
        await storage.createMessage({ roomId, playerId: 0, playerName: sysName(noVoteLang), content: sysMsg("noOneVotedOut", noVoteLang) });
      }
      
      if (gameEnded) {
        broadcastState(roomId);
        return;
      }
      
      const nextPlayers = await storage.getPlayersInRoom(roomId);
      const nextPhase = getFirstNightPhase(nextPlayers);
      await storage.updateRoom(roomId, { status: 'night', phase: nextPhase, turn: (room.turn || 0) + 1, lastUpdated: new Date(Date.now() + revealDelayMs) });
      actions.votes.clear();
      actions.skipDiscussion?.clear(); // fresh skip tally every round
      actions.mafiaKills.clear();
      actions.doctorSaves.clear();
      actions.detectiveChecks.clear();
      actions.guards.clear();
      actions.shots.clear();
      gameActions.set(roomId, actions);
      broadcastState(roomId);
      const nextSettings = room.settings as any;
      const nextDuration = getNightPhaseDuration(nextPhase, nextSettings);
      const nextTimer = setTimeout(() => advancePhase(roomId, wss, storage, roomClients, clients, gameActions), nextDuration + revealDelayMs);
      phaseTimers.set(roomId, nextTimer);
      void scheduleBotQuickActions(roomId, wss, storage, roomClients, clients, gameActions);
      return;
    }
  }
  const room = await storage.getRoom(roomId);
  if (!room) return;

  const lang: string = normalizeLang((room.settings as any)?.language);
  const players = await storage.getPlayersInRoom(roomId);
  const actions = gameActions.get(roomId) || { votes: new Map(), mafiaKills: new Map(), doctorSaves: new Map(), detectiveChecks: new Map(), guards: new Map(), shots: new Map() };

  if (room.status === 'day') {
    if (room.phase === 'discussion') {
      console.log(`[Room ${roomId}] Day Phase: Discussion -> Voting`);
      await storage.updateRoom(roomId, { phase: 'voting', lastUpdated: new Date() });
      broadcastState(roomId);
      void scheduleBotQuickActions(roomId, wss, storage, roomClients, clients, gameActions);
    } else if (room.phase === 'voting') {
      const voteCounts = new Map<number, number>();
      const voteResults: { voterName: string, targetName: string }[] = [];
      
      actions.votes.forEach((targetId: number, voterId: number) => {
        const voter = players.find((p: Player) => p.id === voterId);
        // A revealed Mayor's vote counts double.
        const voteWeight = voter && mayorRevealed.get(roomId)?.has(voter.id) ? 2 : 1;
        voteCounts.set(targetId, (voteCounts.get(targetId) || 0) + voteWeight);
        const target = players.find((p: Player) => p.id === targetId);
        if (voter && target) {
          voteResults.push({ voterName: voter.name, targetName: target.name });
        }
      });

      if (voteResults.length > 0 && (room.settings as any).showVoteResults === true) {
        let voteSummary = sysMsg("votingResultsHeader", lang);
        voteResults.forEach(res => { voteSummary += sysMsg("votedForLine", lang, { voter: res.voterName, target: res.targetName }); });
        await storage.createMessage({ roomId, playerId: 0, playerName: sysName(lang), content: voteSummary });
      }
      
      const voteHistoryEntry: any = { type: 'vote', turn: room.turn, results: voteResults, eliminated: null };
      if (voteResults.length > 0) {
        const history = gameHistory.get(roomId) || [];
        history.push(voteHistoryEntry);
        gameHistory.set(roomId, history);
      }

      let topTargetId = resolveVoteOutcome(roomId, voteCounts, actions.votes, players);
      let maxVotes = topTargetId !== -1 ? (voteCounts.get(topTargetId) || 0) : 0;

      let gameEnded = false;
      if (topTargetId !== -1) {
        const victim = players.find((p: Player) => p.id === topTargetId);
        if (victim) {
          await storage.updatePlayer(topTargetId, { isAlive: false });
          voteHistoryEntry.eliminated = {
            name: victim.name,
            // Bug fix: this always sent the real role regardless of the
            // room's showRoleReveal setting — the live elimination overlay
            // (see the client) already correctly hid the role badge when
            // this setting is off, but the Game Chronicle / end-screen
            // history list read this same field directly and always showed
            // it anyway, since nothing here ever masked it. 'unknown' is
            // the same sentinel already used elsewhere in this file
            // (see the player-list role masking below) for a hidden role.
            role: (room.settings as any)?.showRoleReveal !== false ? (victim.role || "civilian") : "unknown",
          };
          await storage.createMessage({ roomId, playerId: 0, playerName: sysName(lang), content: buildRoleRevealSentence(victim.name, victim.role || "civilian", players, lang, "voted", (room.settings as any)?.showRoleReveal !== false) });
          recordDeathStory(roomId, victim.id, getRandomDeathStory(victim.name, lang));
          revealDelayMs = ELIMINATION_REVEAL_MS; // overlay always shows for 5s regardless of showRoleReveal — that setting only hides the role text inside it

          if (victim.role === 'jester') {
            const victimName = victim.name;
            gameEnded = true;
            setTimeout(async () => {
              await storage.updateRoom(roomId, { status: 'ended' });
              await storage.createMessage({ roomId, playerId: 0, playerName: sysName(lang), content: sysMsg("jesterWinsBody", lang, { name: victimName }) });
              await finalizeGameEnd(roomId, storage, 'jester', gameActions);
              broadcastState(roomId);
            }, revealDelayMs);
          } else {
            const remainingPlayers = await storage.getPlayersInRoom(roomId);
            const remainingMafia = remainingPlayers.filter((p: Player) => p.role === 'mafia' && p.isAlive);
            const remainingInnocents = remainingPlayers.filter((p: Player) => p.role !== 'mafia' && p.isAlive);
            if (remainingMafia.length === 0) {
              gameEnded = true;
              setTimeout(async () => {
                await storage.updateRoom(roomId, { status: 'ended' });
                await storage.createMessage({ roomId, playerId: 0, playerName: sysName(lang), content: sysMsg("mafiaEliminatedCiviliansWin", lang) });
                await finalizeGameEnd(roomId, storage, 'civilians', gameActions);
                broadcastState(roomId);
              }, revealDelayMs);
            } else if (remainingMafia.length >= remainingInnocents.length) {
              gameEnded = true;
              setTimeout(async () => {
                await storage.updateRoom(roomId, { status: 'ended' });
                await storage.createMessage({ roomId, playerId: 0, playerName: sysName(lang), content: sysMsg("mafiaTookOverMafiaWins", lang) });
                await finalizeGameEnd(roomId, storage, 'mafia', gameActions);
                broadcastState(roomId);
              }, revealDelayMs);
            }
          }
        }
      } else {
        await storage.createMessage({ roomId, playerId: 0, playerName: sysName(lang), content: sysMsg("noOneVotedOut", lang) });
      }

      if (!gameEnded) {
        const nextPlayers = await storage.getPlayersInRoom(roomId);
        const nextPhase = getFirstNightPhase(nextPlayers);
        await storage.updateRoom(roomId, { status: 'night', phase: nextPhase, turn: (room.turn || 0) + 1, lastUpdated: new Date(Date.now() + revealDelayMs) });
      }
      actions.mafiaKills.clear();
      actions.doctorSaves.clear();
      actions.detectiveChecks.clear();
      actions.votes.clear();
      actions.skipDiscussion?.clear(); // fresh skip tally every round
      actions.guards.clear();
      actions.shots.clear();
      gameActions.set(roomId, actions);

      if (gameEnded) {
        broadcastState(roomId);
        return;
      }
    }
  } else if (room.status === 'night') {
    // Special case: Mafia phase always ends the game immediately if there's
    // no living Mafia left, regardless of what other roles are in play.
    if (room.phase === 'mafia') {
      const aliveMafia = players.filter((p: Player) => p.role === 'mafia' && p.isAlive);
      if (aliveMafia.length === 0) {
        console.log(`[Room ${roomId}] All mafia eliminated! Ending game.`);
        await storage.updateRoom(roomId, { status: 'ended' });
        await storage.createMessage({ roomId, playerId: 0, playerName: sysName(lang), content: sysMsg("mafiaEliminatedCiviliansWin", lang) });
        await finalizeGameEnd(roomId, storage, 'civilians', gameActions);
        broadcastState(roomId);
        return;
      }
    }

    const nextNightPhase = getNextNightPhase(room.phase, players);

    if (nextNightPhase) {
      // There's still a living role holder left to act tonight — move to
      // their phase. Any role with nobody alive holding it (e.g. no Doctor
      // in this game) is skipped automatically by getNextNightPhase.
      console.log(`[Room ${roomId}] Night Phase: ${room.phase} -> ${nextNightPhase}`);
      await storage.updateRoom(roomId, { phase: nextNightPhase, lastUpdated: new Date() });
      broadcastState(roomId);
    } else {
      // No more night roles left to act — resolve the night and move to Day.
      console.log(`[Room ${roomId}] Night Phase: ${room.phase} -> Day Discussion`);
      const history = gameHistory.get(roomId) || [];
      const nightData: any = { type: 'night', turn: room.turn, events: [] };

      let nightSummary = sysMsg("nightHasEnded", lang);
      const deadTonight = new Set<number>();
      let anyoneDied = false;

      // Step 1-2: figure out this night's targets, then map every attacker onto their target.
      // Mafia doesn't need consensus — every distinct target a mafia member
      // picked gets attacked for real (no more majority-vote-to-one-kill).
      const mafiaTargetIds = new Set<number>(Array.from(actions.mafiaKills.values()));
      // Only one Bodyguard's guard matters for resolution purposes — if several
      // are alive, each acted independently, but we resolve per attacked target below.
      const guardEntries = Array.from(actions.guards.entries()); // [bodyguardId, targetId][]
      const healedIds = new Set(Array.from(actions.doctorSaves.values()));

      type AttackerRef = { type: 'mafia' | 'vigilante'; id?: number };
      const targetAttackedBy = new Map<number, AttackerRef[]>();
      mafiaTargetIds.forEach((targetId: number) => {
        if (!targetAttackedBy.has(targetId)) targetAttackedBy.set(targetId, []);
        targetAttackedBy.get(targetId)!.push({ type: 'mafia' });
      });
      actions.shots.forEach((targetId: number, vigilanteId: number) => {
        if (!targetAttackedBy.has(targetId)) targetAttackedBy.set(targetId, []);
        targetAttackedBy.get(targetId)!.push({ type: 'vigilante', id: vigilanteId });
      });

      let newGuiltVigilanteId: number | null = null;

      if (targetAttackedBy.size === 0) {
        nightSummary += sysMsg("nothingHappenedNight", lang);
      }

      // Step 3: resolve each attacked target once.
      for (const [targetId, attackers] of Array.from(targetAttackedBy.entries())) {
        if (attackers.length === 0) continue;
        const victim = players.find((p: Player) => p.id === targetId);
        if (!victim) continue;

        const guardedBy = guardEntries.find(([, guardTargetId]) => guardTargetId === targetId)?.[0];

        if (guardedBy !== undefined) {
          // Bodyguard protection: they sacrifice themselves and block exactly ONE attacker.
          const guardian = players.find((p: Player) => p.id === guardedBy);
          if (guardian && guardian.isAlive) {
            deadTonight.add(guardian.id);
            anyoneDied = true;
            nightSummary += sysMsg("bodyguardDied", lang, { name: guardian.name });
            nightData.events.push({ type: 'bodyguard_death', target: guardian.name, role: 'bodyguard' });

            // Retaliation: the first attacker dies too.
            const blocked = attackers[0];
            if (blocked.type === 'mafia') {
              const aliveMafiaNow = players.filter((p: Player) => p.role === 'mafia' && p.isAlive && !deadTonight.has(p.id));
              if (aliveMafiaNow.length > 0) {
                const fallenMafia = aliveMafiaNow[Math.floor(Math.random() * aliveMafiaNow.length)];
                deadTonight.add(fallenMafia.id);
                nightSummary += sysMsg("attackerRetaliated", lang);
                nightData.events.push({ type: 'retaliation_death', target: fallenMafia.name, role: 'mafia' });
              }
            } else if (blocked.type === 'vigilante' && blocked.id) {
              const vigi = players.find((p: Player) => p.id === blocked.id);
              if (vigi && vigi.isAlive && !deadTonight.has(vigi.id)) {
                deadTonight.add(vigi.id);
                nightSummary += sysMsg("attackerRetaliated", lang);
                nightData.events.push({ type: 'retaliation_death', target: vigi.name, role: 'vigilante' });
              }
            }

            // The Bodyguard only blocks ONE attacker — if a second attacker also
            // hit this same target tonight, and the Doctor didn't heal them, the
            // target still dies.
            if (attackers.length > 1 && !healedIds.has(targetId)) {
              deadTonight.add(targetId);
              anyoneDied = true;
              {
          const killStory = getRandomDeathStory(victim.name, lang);
          recordDeathStory(roomId, victim.id, killStory);
          nightSummary += `${buildRoleRevealSentence(victim.name, victim.role || "civilian", players, lang, "killed", (room.settings as any)?.showRoleReveal !== false)} ${killStory}`;
        }
              nightData.events.push({ type: 'combined_kill', target: victim.name, role: victim.role });
              const secondAttacker = attackers[1];
              if (secondAttacker.type === 'vigilante' && victim.role !== 'mafia') newGuiltVigilanteId = secondAttacker.id || null;
            } else if (attackers.length > 1 && healedIds.has(targetId)) {
              nightSummary += doctorSavedMessage(lang);
              nightData.events.push({ type: 'attempt', target: victim.name, saved: true });
            }
            continue;
          }
        }

        // No living Bodyguard covering this target — does the Doctor's heal cover them?
        if (healedIds.has(targetId)) {
          nightSummary += doctorSavedMessage(lang);
          nightData.events.push({ type: 'attempt', target: victim.name, saved: true });
          continue;
        }

        // No protection at all — the target dies.
        deadTonight.add(targetId);
        anyoneDied = true;
        {
          const killStory = getRandomDeathStory(victim.name, lang);
          recordDeathStory(roomId, victim.id, killStory);
          nightSummary += `${buildRoleRevealSentence(victim.name, victim.role || "civilian", players, lang, "killed", (room.settings as any)?.showRoleReveal !== false)} ${killStory}`;
        }
        nightData.events.push({ type: 'kill', target: victim.name, role: victim.role });

        // Guilt: any Vigilante who shot this target dies of guilt if the target wasn't Mafia.
        const vigiAttacker = attackers.find(a => a.type === 'vigilante');
        if (vigiAttacker && victim.role !== 'mafia') newGuiltVigilanteId = vigiAttacker.id || null;
      }

      // Apply all deaths from tonight in one pass.
      for (const deadId of Array.from(deadTonight)) {
        await storage.updatePlayer(deadId, { isAlive: false });
      }

      if (anyoneDied) revealDelayMs = ELIMINATION_REVEAL_MS; // overlay always shows for 5s regardless of showRoleReveal — that setting only hides the role text inside it

      // Guilt catches up: if a Vigilante shot an innocent last night, they die now.
      const pendingGuiltId = vigilanteGuiltPending.get(roomId);
      if (pendingGuiltId && !deadTonight.has(pendingGuiltId)) {
        const guiltyVigi = players.find((p: Player) => p.id === pendingGuiltId);
        if (guiltyVigi && guiltyVigi.isAlive) {
          await storage.updatePlayer(guiltyVigi.id, { isAlive: false });
          deadTonight.add(guiltyVigi.id);
          revealDelayMs = ELIMINATION_REVEAL_MS; // overlay always shows for 5s regardless of showRoleReveal — that setting only hides the role text inside it
          nightSummary += sysMsg("vigilanteGuiltDied", lang, { name: guiltyVigi.name });
          nightData.events.push({ type: 'guilt_death', target: guiltyVigi.name, role: 'vigilante' });
        }
      }
      if (newGuiltVigilanteId) {
        vigilanteGuiltPending.set(roomId, newGuiltVigilanteId);
      } else {
        vigilanteGuiltPending.delete(roomId);
      }

      actions.detectiveChecks.forEach((targetId: number, detectiveId: number) => {
        const target = players.find((p: Player) => p.id === targetId);
        if (target) {
          nightData.events.push({ type: 'detective_check', target: target.name, isMafia: target.role === 'mafia', detectiveId });
        }
      });

      history.push(nightData);
      gameHistory.set(roomId, history);

      await storage.createMessage({ roomId, playerId: 0, playerName: sysName(lang), content: nightSummary });
      await storage.updateRoom(roomId, { status: 'day', phase: 'discussion', lastUpdated: new Date(Date.now() + revealDelayMs) });
      actions.votes.clear();
      actions.skipDiscussion?.clear(); // fresh skip tally every round
      actions.mafiaKills.clear();
      actions.doctorSaves.clear();
      actions.detectiveChecks.clear();
      actions.guards.clear();
      actions.shots.clear();
      broadcastState(roomId);
    }
  }

  gameActions.set(roomId, actions);
  
  const updatedPlayersRef = await storage.getPlayersInRoom(roomId);
  const aliveMafiaCount = updatedPlayersRef.filter((p: Player) => p.role === 'mafia' && p.isAlive).length;
  const aliveCiviliansCount = updatedPlayersRef.filter((p: Player) => p.role !== 'mafia' && p.isAlive).length;

  const currentRoom = await storage.getRoom(roomId);
  if (currentRoom) {
    // Guard against double-firing: if an earlier branch in this same call
    // already ended the game (and awarded wins via finalizeGameEnd), don't
    // re-evaluate and award wins a second time here.
    if (currentRoom.status !== 'ended' && (aliveMafiaCount === 0 || aliveMafiaCount >= aliveCiviliansCount)) {
      const winner = aliveMafiaCount === 0 ? 'civilians' : 'mafia';
      const history = gameHistory.get(roomId) || [];
      const playersInRoom = await storage.getPlayersInRoom(roomId);
      history.push({
        type: 'game_end',
        winner,
        roles: playersInRoom.map((p: Player) => ({ name: p.name, role: p.role }))
      });
      gameHistory.set(roomId, history);

      // Don't flip status to 'ended' immediately — the death was just
      // broadcast moments ago as part of the normal day-transition above,
      // and the client's elimination overlay is keyed off room.status not
      // yet being 'ended'. Flipping it right away would force-dismiss that
      // overlay before the player has had a chance to see it.
      setTimeout(async () => {
        await storage.updateRoom(roomId, { status: 'ended' });
        await finalizeGameEnd(roomId, storage, winner, gameActions);
        broadcastState(roomId);
      }, ELIMINATION_REVEAL_MS);
    } else if (currentRoom.status === 'ended') {
      // Already ended by an earlier branch this call — nothing more to do.
    } else {
      let duration = (currentRoom.settings as any).phaseDuration * 1000 || PHASE_DURATION;
      if (currentRoom.status === 'night') {
        duration = getNightPhaseDuration(currentRoom.phase, currentRoom.settings as any);
      } else if (currentRoom.status === 'day' && currentRoom.phase === 'discussion') {
        // Feature: Discussion timer, separate from voting — falls back to
        // phaseDuration if a room's settings predate this field. Floor at
        // 10s for the same reason getNightPhaseDuration floors at 5s: guard
        // against stale/low settings on rooms created before the minimum
        // was enforced.
        const discussionSettingSeconds = (currentRoom.settings as any).discussionDuration ?? (currentRoom.settings as any).phaseDuration;
        duration = Math.max((discussionSettingSeconds * 1000) || PHASE_DURATION, 10000);
      } else if (currentRoom.status === 'day' && currentRoom.phase === 'voting') {
        duration = Math.max(duration, 5000);
      }
      // revealDelayMs is only ever nonzero here when this phase's lastUpdated was
      // itself pushed into the future above (an elimination just happened) — keep
      // the real timer in sync with that so the phase doesn't get cut short.
      const timer = setTimeout(() => advancePhase(roomId, wss, storage, roomClients, clients, gameActions), duration + revealDelayMs);
      phaseTimers.set(roomId, timer);
      void scheduleBotQuickActions(roomId, wss, storage, roomClients, clients, gameActions);
    }
  }
  broadcastState(roomId);
}

const clients = new Map<string, WebSocket>();
const roomClients = new Map<number, Set<string>>();
// Feature: synced chat message reactions. messageId -> emote -> player IDs.
// In-memory only (not persisted to the messages table), same lifetime
// tradeoff as afkReports/gameActions above — cleared on replay below.
const messageReactionsByRoom = new Map<number, Record<number, Record<string, number[]>>>();
// Feature: Pre-game ready-up lobby — per-room grace-period timer + its
// deadline (for broadcasting a countdown), and an in-process guard against
// the grace-period timer and a host's "Start Now" click both firing.
const readyTimers = new Map<number, NodeJS.Timeout>();
const readyDeadlines = new Map<number, number>();
const startingRooms = new Set<number>();

function clearReadyTimer(roomId: number) {
  const timer = readyTimers.get(roomId);
  if (timer) clearTimeout(timer);
  readyTimers.delete(roomId);
  readyDeadlines.delete(roomId);
}

const gameActions = new Map<number, {
  votes: Map<number, number>,
  mafiaKills: Map<number, number>,
  doctorSaves: Map<number, number>,
  detectiveChecks: Map<number, number>,
  guards: Map<number, number>,
  shots: Map<number, number>
}>();

// Feature: End-screen reactions. Ephemeral — not stored anywhere, not part
// of GameState, just relayed to whoever's currently connected to this room
// via the same roomClients/clients session index broadcastState uses.
// Anyone connected after this fires simply never sees it, which is correct
// for a live "flair" reaction, not a replay of past reactions.
function broadcastReaction(roomId: number, payload: { id: string; emoji: string; playerName: string }) {
  const sessions = roomClients.get(roomId);
  if (!sessions || sessions.size === 0) return;
  sessions.forEach((sessionId) => {
    const ws = clients.get(sessionId);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: WS_EVENTS.REACTION, payload }));
    }
  });
}

// Feature: Player title tags. wins/gamesPlayed/mvpCount on a Player row are
// per-room-session counters, not lifetime totals (see getWinsSummary above,
// which SUMs across every room row for an account) — so a tier computed
// straight from a single player row would reset every time someone joins a
// new room. This does one batched query for every distinct supabaseUserId
// currently in the room and attaches the resulting lifetime tier directly
// onto each player object before it's sent to clients. Guests/bots (no
// supabaseUserId) simply get titleTier: null — title tags are opt-in to
// having an account, same tradeoff friendships and private-lobby invites
// already make.
const TITLE_TIERS = [
  { id: "legend", minWins: 20, minMvp: 5 },
  { id: "veteran", minWins: 5, minMvp: 0 },
] as const;
async function attachTitleTiers<T extends Player>(players: T[]): Promise<(T & { titleTier: string | null })[]> {
  const ids = Array.from(new Set(players.map((p) => p.supabaseUserId).filter((id): id is string => !!id)));
  if (ids.length === 0) return players.map((p) => ({ ...p, titleTier: null }));
  try {
    const result = await pool.query(
      "SELECT supabase_user_id, COALESCE(SUM(wins), 0)::int AS total_wins, COALESCE(SUM(mvp_count), 0)::int AS total_mvp FROM players WHERE supabase_user_id = ANY($1) GROUP BY supabase_user_id",
      [ids]
    );
    const byId = new Map(result.rows.map((r: any) => [r.supabase_user_id, { wins: r.total_wins, mvp: r.total_mvp }]));
    return players.map((p) => {
      const totals = p.supabaseUserId ? byId.get(p.supabaseUserId) : null;
      if (!totals) return { ...p, titleTier: null };
      const tier = TITLE_TIERS.find((t) => totals.wins >= t.minWins || totals.mvp >= t.minMvp);
      return { ...p, titleTier: tier?.id ?? null };
    });
  } catch (err) {
    console.error("attachTitleTiers error:", err);
    return players.map((p) => ({ ...p, titleTier: null }));
  }
}

async function broadcastState(roomId: number) {
  const sessions = roomClients.get(roomId);
  if (!sessions || sessions.size === 0) return;

  const room = await storage.getRoom(roomId);
  if (!room) return;
  const players = await attachTitleTiers(await storage.getPlayersInRoom(roomId));
  
  let messages: Message[] = [];
  try {
    messages = await storage.getMessagesByRoom(roomId);
  } catch (err) {
    console.error("Error fetching messages for room", roomId, err);
  }

  sessions.forEach(sessionId => {
    const ws = clients.get(sessionId);
    if (ws && ws.readyState === WebSocket.OPEN) {
      const me = players.find((p: Player) => p.sessionId === sessionId);
      const actions = gameActions.get(roomId);
      const myAction = me ? {
        vote: actions?.votes.get(me.id),
        kill: me.role === 'mafia' ? actions?.mafiaKills.get(me.id) || null : null,
        heal: me.role === 'doctor' ? actions?.doctorSaves.get(me.id) || null : null,
        check: me.role === 'detective' ? actions?.detectiveChecks.get(me.id) || null : null,
        guard: me.role === 'bodyguard' ? actions?.guards.get(me.id) || null : null,
        shoot: me.role === 'vigilante' ? actions?.shots.get(me.id) || null : null,
        skippedDiscussion: !!actions?.skipDiscussion?.has(me.id),
      } : null;

      const roleSanitizedPlayers = players.map((p: Player) => {
         if (room.status === 'lobby' || room.status === 'ended') return p;
         if (me?.id === p.id) return p;
         // Feature: no-spoiler spectator link. A no-spoiler spectator falls
         // through to the same rules an ordinary alive Civilian gets below,
         // instead of the full-visibility treatment every other dead
         // player/spectator gets.
         if (me && !me.isAlive && !(me.isSpectator && (me as any).spectatorNoSpoilers)) return p;
         // A dead player's role is only shown to the rest of the room if the host
         // has role-reveal-on-elimination turned on; otherwise it stays hidden
         // like any other living player's role would be.
         if (!p.isAlive) {
           return (room.settings as any).showRoleReveal !== false ? p : { ...p, role: 'unknown' };
         }
         // Every role except Civilian gets to recognize others sharing their
         // role (this covers actual teams like Mafia, but also lets solo
         // roles like multiple Doctors/Bodyguards/Vigilantes/Mayors/Jesters
         // know who else shares their role, same as before).
         if (me?.role && me.role !== 'civilian' && p.role === me.role) return p;
         return { ...p, role: 'unknown' }; 
      });
      // Security fix (#8): the role redaction above never touched sessionId
      // or supabaseUserId, so every player in the room received everyone
      // else's raw sessionId — the SAME value the WS 'join' action and
      // GET /api/players/:sessionId/credits treat as the sole credential
      // for that player. Anyone in a room could read every other player's
      // sessionId straight out of this broadcast and fully impersonate
      // them (vote, chat, read their private role channel, read their
      // credits). Stripped from everyone except the recipient's own entry.
      const sanitizedPlayers = redactPrivateFields(roleSanitizedPlayers, me?.id);

      const revealedMayorIds = Array.from(mayorRevealed.get(roomId) || []);
      const myBullets = me?.role === 'vigilante' ? (vigilanteBullets.get(roomId)?.get(me.id) ?? 0) : undefined;

      // Graveyard chat: messages tagged isSpectator (sent by dead real
      // players AND by joined-as-spectator viewers alike, since both have
      // isAlive: false) are only visible, while the match is still live, to
      // real dead players — never to a spectator of either kind (a plain
      // strategy-studying spectator, or a no-spoiler streamer viewer), who
      // were never part of that conversation. Once room.status is 'ended',
      // it opens up to everyone, spectators included — same principle as
      // Final Roles Revealed showing everyone's role regardless of who
      // survived, since there's no more strategic advantage to hiding it
      // after the game is actually over.
      // Mafia chat: messages tagged isMafiaChat are only sent to alive mafia
      // players — never to the rest of the room, not even at the network level,
      // and never reopens after the game ends (unlike graveyard chat above) —
      // it was a means to an end during play, not something meant to be a
      // post-game reveal the way the graveyard's conversation is.
      const visibleMessages = messages.filter((m: Message) => {
        if ((m as any).isSpectator) return room.status === 'ended' || (!!me && !me.isAlive && !me.isSpectator);
        if ((m as any).isMafiaChat) return !!me && me.isAlive && me.role === 'mafia';
        return true;
      });

      const aliveMafiaCount = players.filter((p: Player) => p.isAlive && p.role === 'mafia').length;
      const mafiaChatAvailable = !!me && me.isAlive && me.role === 'mafia' && aliveMafiaCount >= 2;

      // Feature: skip-discussion tally, shown alongside the button so
      // everyone can see how close the room is to the >50% threshold.
      const discussionSkipTally = (room.status === 'day' && room.phase === 'discussion')
        ? { count: players.filter((p: Player) => p.isAlive && actions?.skipDiscussion?.has(p.id)).length, total: players.filter((p: Player) => p.isAlive).length }
        : null;

      // Lets mafia teammates see "who's locked in" during the mafia phase
      // without revealing WHO each teammate targeted — the "SELECTED" state
      // on player cards only ever reflected your own local click, so a
      // teammate (especially a bot) deciding didn't show up anywhere.
      const mafiaTeammatesActedIds = mafiaChatAvailable
        ? players.filter((p: Player) => p.isAlive && p.role === 'mafia' && actions?.mafiaKills.has(p.id)).map((p: Player) => p.id)
        : undefined;

      ws.send(JSON.stringify({
        type: WS_EVENTS.STATE_UPDATE,
        payload: {
          room, players: sanitizedPlayers,
          me: me ? { ...me, currentAction: myAction, crowdFavoritePick: crowdFavoriteVotes.get(roomId)?.get(me.id) ?? null } : me,
          messages: visibleMessages,
          revealedMayorIds,
          myBullets,
          mafiaChatAvailable,
          mafiaTeammatesActedIds,
          discussionSkipTally,
          deathStories: Object.fromEntries(deathStoriesByRoom.get(roomId) ?? []),
          lobbyCountdownEndsAt: room.status === 'lobby' ? (readyDeadlines.get(roomId) ?? null) : null,
          // True while turn 1's real clock is still being held for real
          // players to finish their role reveal / tutorial (see
          // turnOneReadyGates). Clients show the full, frozen duration
          // instead of counting down to 0 while the server isn't counting.
          turnOneGateActive: turnOneReadyGates.has(roomId),
          messageReactions: messageReactionsByRoom.get(roomId) || {},
        }
      }));
    }
  });
}

// Feature: seeded bot games. Keeps ~25 bot-only rooms in the public browser /
// Quick Match so it never looks empty: a mix of already-started bot games
// (spectate only) and open lobbies (bots seated, one seat left for a human).
// Role mixes vary per room (1-2 mafia, 2-4 special roles, always at least
// 1 mafia and 1 civilian) so the browser's role preview differs per game.
const SEED_ROOM_TARGET = 25;
const SEED_CHECK_INTERVAL_MS = 3 * 60 * 1000;
// 10 spectate-only + 15 playable, shuffled fresh on every cold start so the
// order in the list differs each time.
function buildSeedPattern(): Array<"spectate" | "real"> {
  const kinds: Array<"spectate" | "real"> = [
    ...Array(10).fill("spectate"), ...Array(15).fill("real"),
  ];
  for (let i = kinds.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [kinds[i], kinds[j]] = [kinds[j], kinds[i]];
  }
  return kinds;
}
const SEED_SPECIAL_POOL = ["detective", "doctor", "bodyguard", "vigilante", "mayor", "jester"] as const;

// Plain, familiar compositions mixed in alongside the randomized ones.
const SEED_CLASSIC_MIXES: Array<Record<string, number>> = [
  { mafiaCount: 1, doctorCount: 1, detectiveCount: 1, civilianCount: 3 },
  { mafiaCount: 1, doctorCount: 1, detectiveCount: 1, civilianCount: 4 },
  { mafiaCount: 2, doctorCount: 1, detectiveCount: 1, civilianCount: 2 },
  { mafiaCount: 2, doctorCount: 1, detectiveCount: 1, civilianCount: 3 },
  { mafiaCount: 2, doctorCount: 1, detectiveCount: 1, civilianCount: 4 },
];

function generateSeedRoleMix(): Record<string, number> {
  if (Math.random() < 0.4) {
    const classic = SEED_CLASSIC_MIXES[Math.floor(Math.random() * SEED_CLASSIC_MIXES.length)];
    return {
      mafiaCount: 0, civilianCount: 0, detectiveCount: 0, doctorCount: 0,
      bodyguardCount: 0, vigilanteCount: 0, mayorCount: 0, jesterCount: 0,
      ...classic,
    };
  }
  const total = 6 + Math.floor(Math.random() * 3); // 6-8 players
  const mafiaCount = total >= 7 && Math.random() < 0.6 ? 2 : 1;
  const numSpecials = Math.min(2 + Math.floor(Math.random() * 3), total - mafiaCount - 1); // 2-4
  const pool = [...SEED_SPECIAL_POOL];
  const chosen: string[] = [];
  // Lean on the "fun" roles so rooms visibly differ from each other.
  const featured = ["bodyguard", "vigilante", "mayor", "jester"];
  const first = featured[Math.floor(Math.random() * featured.length)];
  chosen.push(first);
  pool.splice(pool.indexOf(first as any), 1);
  while (chosen.length < numSpecials && pool.length > 0) {
    chosen.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
  }
  const counts: Record<string, number> = {
    mafiaCount,
    civilianCount: Math.max(1, total - mafiaCount - chosen.length),
    detectiveCount: 0, doctorCount: 0, bodyguardCount: 0, vigilanteCount: 0, mayorCount: 0, jesterCount: 0,
  };
  for (const role of chosen) counts[`${role}Count`] = 1;
  return counts;
}

async function createSeedRoom(kind: "spectate" | "real", wss: WebSocketServer, storage: any, roomClients: Map<number, Set<string>>, clients: Map<string, WebSocket>, gameActions: Map<number, any>) {
  const mix = generateSeedRoleMix();
  const total = Object.values(mix).reduce((a, b) => a + b, 0);
  const room = await storage.createRoom({
    ...mix,
    phaseDuration: 30, discussionDuration: 30, mafiaDuration: 15, doctorDuration: 15, detectiveDuration: 15,
    bodyguardDuration: 15, vigilanteDuration: 15,
    isPrivate: false,
    seeded: true,
  } as any);
  // Real-game lobbies leave exactly one seat open for the joining human.
  const botCount = kind === "real" ? total - 1 : total;
  for (let i = 0; i < botCount; i++) {
    await storage.createPlayer({
      roomId: room.id,
      name: BOT_NAMES[i % BOT_NAMES.length] + "_" + Math.floor(Math.random() * 1000),
      avatar: BOT_AVATARS[Math.floor(Math.random() * BOT_AVATARS.length)],
      avatarConfig: {},
      role: null,
      isAlive: true,
      isHost: false,
      sessionId: "bot-" + randomUUID(),
      isSpectator: false,
      isBot: true,
      wins: 0,
      gamesPlayed: 0,
      achievements: [],
      gameHistory: [],
    });
  }
  if (kind === "spectate") {
    seedHeldRooms.add(room.id);
    await beginGame(room.id, wss, storage, roomClients, clients, gameActions, true);
  }
}

// Bug fix: a started game's clock lives only in memory (phaseTimers). Every
// deploy/restart wipes those, but the room stays in the database as
// "night"/"day" forever — frozen with a 0s timer, no chat and no bot actions.
// Render's logs showed exactly this after a deploy: ~18 in-progress rooms
// listed and not one phase change logged. These were mostly old games made
// while testing (not seeded ones), so the cleanup has to cover EVERY
// in-progress public room, not just seeded ones.
//  - At boot no game has a clock yet, so every in-progress room is orphaned:
//    end them all (repeated passes, since the room list is capped per call).
//  - After that, end any in-progress room whose phase hasn't changed in a
//    long time (a live game changes phase at least every few minutes).
// Ended rooms drop out of the Quick Match / Join lists on their own.
const SEED_STALE_GAME_MS = 5 * 60 * 1000;
const REAL_STALE_GAME_MS = 10 * 60 * 1000;
const SEED_SPECTATE_MIN = 10; // live bot-only games always kept running for Quick Match Spectate
let seedBootCleanupDone = false;
async function endOrphanedRooms(storage: any, atBoot: boolean): Promise<number> {
  let total = 0;
  for (let pass = 0; pass < (atBoot ? 10 : 1); pass++) {
    const open = await storage.getOpenPublicRooms();
    let endedThisPass = 0;
    for (const { room } of open) {
      if (room.status === "lobby") continue;
      if (seedHeldRooms.has(room.id)) continue; // waiting for its first spectator, not stuck
      if (!atBoot) {
        const seeded = (room.settings as any)?.seeded === true;
        const ageMs = Date.now() - new Date(room.lastUpdated as any).getTime();
        if (ageMs < (seeded ? SEED_STALE_GAME_MS : REAL_STALE_GAME_MS)) continue;
      }
      await storage.updateRoom(room.id, { status: "ended" });
      const t = phaseTimers.get(room.id);
      if (t) { clearTimeout(t); phaseTimers.delete(room.id); }
      endedThisPass++;
    }
    total += endedThisPass;
    if (endedThisPass === 0) break;
  }
  if (total > 0) console.log(`[Seed] Ended ${total} orphaned in-progress room(s)${atBoot ? " at boot" : ""}`);
  return total;
}

let seedingInProgress = false;
async function topUpSeedRooms(wss: WebSocketServer, storage: any, roomClients: Map<number, Set<string>>, clients: Map<string, WebSocket>, gameActions: Map<number, any>) {
  if (seedingInProgress) return;
  seedingInProgress = true;
  try {
    await endOrphanedRooms(storage, !seedBootCleanupDone);
    seedBootCleanupDone = true;
    const open = await storage.getOpenPublicRooms();
    const seededOpen = open.filter(({ room }: any) => (room.settings as any)?.seeded === true);
    // Quick Match Spectate needs live bot-only games. After the cleanup above
    // there may be none (the lobbies alone can already meet the room target),
    // so top up the live ones first, independent of the total.
    const seededFresh = seededOpen.filter(({ room }: any) => room.status !== "lobby" && seedHeldRooms.has(room.id)).length;
    let created = 0;
    for (let i = seededFresh; i < SEED_SPECTATE_MIN; i++) {
      await createSeedRoom("spectate", wss, storage, roomClients, clients, gameActions);
      created++;
    }
    // Then fill up to the overall target with open lobbies.
    const missing = SEED_ROOM_TARGET - (seededOpen.length + created);
    for (let i = 0; i < missing; i++) {
      await createSeedRoom("real", wss, storage, roomClients, clients, gameActions);
    }
    if (created > 0 || missing > 0) {
      console.log(`[Seed] Created ${created} waiting bot game(s) and ${Math.max(0, missing)} lobby room(s)`);
    }
  } catch (err) {
    console.error("topUpSeedRooms error:", err);
  } finally {
    seedingInProgress = false;
  }
}

export async function registerRoutes(httpServer: Server, app: Express): Promise<Server> {
  // Keep-alive: free-tier hosts (Render, Railway, etc.) spin the server down
  // after a period of no incoming traffic. This route gives something to
  // ping, and the setInterval below pings it on its own so the server never
  // sits idle long enough to sleep.
  app.get("/ping", (_req, res) => {
    res.status(200).send("OK");
  });

  setInterval(() => {
    const selfUrl = process.env.SELF_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${process.env.PORT || 5000}`;
    fetch(`${selfUrl}/ping`).catch(() => {
      // Ignore failures — a missed ping just means we try again in 10 minutes.
    });
  }, 10 * 60 * 1000);

  // Reward-system tables. All keyed on supabase_user_id (a real signed-in account)
  // rather than a client-generated sessionId/localStorage token, which is what
  // made the old client-only versions of these features exploitable — clearing
  // localStorage or opening a new incognito tab reset the "identity" the limits
  // were tracked against. Requiring an account closes that off. Dates are always
  // computed server-side (UTC), so the device's clock/timezone can't be gamed either.
  try {
    const bootstrapClient = await pool.connect();
    try {
      await bootstrapClient.query(`
        CREATE TABLE IF NOT EXISTS ad_claims (
          session_id TEXT NOT NULL,
          claim_date TEXT NOT NULL,
          claim_count INT NOT NULL DEFAULT 0,
          last_claim_at TIMESTAMPTZ,
          PRIMARY KEY (session_id, claim_date)
        );
      `);
      await bootstrapClient.query(`ALTER TABLE ad_claims ADD COLUMN IF NOT EXISTS supabase_user_id TEXT;`);
      await bootstrapClient.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS is_mafia_chat BOOLEAN DEFAULT false;`);
      await bootstrapClient.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS is_spectator BOOLEAN DEFAULT false;`);
      await bootstrapClient.query(`
        CREATE TABLE IF NOT EXISTS daily_streaks (
          supabase_user_id TEXT PRIMARY KEY,
          current_streak INT NOT NULL DEFAULT 0,
          longest_streak INT NOT NULL DEFAULT 0,
          last_claim_date TEXT
        );
      `);
      await bootstrapClient.query(`
        CREATE TABLE IF NOT EXISTS ratings (
          supabase_user_id TEXT PRIMARY KEY,
          stars INT NOT NULL,
          rated_at TIMESTAMPTZ NOT NULL,
          last_edit_at TIMESTAMPTZ NOT NULL
        );
      `);
      // Security fix (#3, extended): same exposure class as
      // account_credits/etc. below — created at runtime, after the
      // migration that locked down the original table set, with no RLS.
      // A stranger with the anon key could otherwise read or overwrite
      // anyone's rating directly through the Supabase REST API.
      await lockDownTableFromPublicApi(bootstrapClient, "ratings");
      await bootstrapClient.query(`
        CREATE TABLE IF NOT EXISTS referral_links (
          supabase_user_id TEXT PRIMARY KEY,
          code TEXT UNIQUE NOT NULL
        );
      `);
      // Security fix (#3): this table (and account_activity, account_credits,
      // account_syndicate_pass, referral_claims below) never had RLS enabled —
      // they're all created here at runtime, after the migration that locked
      // down users/user_mfa/rooms/players/messages/ad_claims already ran. Any
      // public-schema table with no RLS is fully readable/writable through
      // the Supabase REST API using the published anon key this app serves to
      // every browser via /api/config — for these specifically, that means a
      // stranger could read or overwrite someone else's credit balance,
      // Syndicate Pass status, or referral records directly. This server's
      // own queries never go through the REST API (straight to Postgres via
      // `pool`/`db`), so a deny-all policy for both anon and authenticated
      // doesn't affect how this app actually reads or writes these tables.
      await lockDownTableFromPublicApi(bootstrapClient, "referral_links");
      await bootstrapClient.query(`ALTER TABLE referral_links ADD COLUMN IF NOT EXISTS signup_ip TEXT;`);
      await bootstrapClient.query(`ALTER TABLE referral_links ADD COLUMN IF NOT EXISTS signup_device_id TEXT;`);
      await bootstrapClient.query(`
        CREATE TABLE IF NOT EXISTS referral_claims (
          id SERIAL PRIMARY KEY,
          referrer_user_id TEXT NOT NULL,
          referred_user_id TEXT UNIQUE NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
      `);
      await lockDownTableFromPublicApi(bootstrapClient, "referral_claims");
      // Referral fraud prevention: claims start 'pending' and only pay out once
      // the referred account has genuinely played (see tryResolveReferralClaim),
      // or get 'denied'/'flagged' instead of ever being paid.
      await bootstrapClient.query(`ALTER TABLE referral_claims ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending';`);
      await bootstrapClient.query(`ALTER TABLE referral_claims ADD COLUMN IF NOT EXISTS signup_ip TEXT;`);
      await bootstrapClient.query(`ALTER TABLE referral_claims ADD COLUMN IF NOT EXISTS signup_device_id TEXT;`);
      await bootstrapClient.query(`ALTER TABLE referral_claims ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;`);
      await bootstrapClient.query(`
        CREATE TABLE IF NOT EXISTS account_activity (
          supabase_user_id TEXT PRIMARY KEY,
          games_completed INT NOT NULL DEFAULT 0,
          games_with_activity INT NOT NULL DEFAULT 0,
          afk_reports INT NOT NULL DEFAULT 0
        );
      `);
      await lockDownTableFromPublicApi(bootstrapClient, "account_activity");
      await bootstrapClient.query(`
        CREATE TABLE IF NOT EXISTS account_credits (
          supabase_user_id TEXT PRIMARY KEY,
          credits INT NOT NULL DEFAULT 0
        );
      `);
      await lockDownTableFromPublicApi(bootstrapClient, "account_credits");
      // Security fix (#5/#7): there was previously NO server-side record of
      // Syndicate Pass ownership anywhere — the client trusted a redirect
      // query param and a localStorage flag as if they were proof of
      // payment. This table is the authoritative source of truth; see
      // /api/account/syndicate-pass below and the note there about the
      // one remaining piece (the Stripe webhook handler) needed to write to it.
      await bootstrapClient.query(`
        CREATE TABLE IF NOT EXISTS account_syndicate_pass (
          supabase_user_id TEXT PRIMARY KEY,
          active BOOLEAN NOT NULL DEFAULT true,
          purchased_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
      `);
      await lockDownTableFromPublicApi(bootstrapClient, "account_syndicate_pass");
      // Security fix (#10): loot crate opens used to be entirely client-side
      // (random roll, credit debit, and cosmetic ownership all computed and
      // stored in localStorage), so editing localStorage granted unlimited
      // free crate opens and cosmetics. This table is the authoritative
      // ownership record; see /api/loot-crate/open below, which now does the
      // roll and the credit math server-side in one transaction.
      await bootstrapClient.query(`
        CREATE TABLE IF NOT EXISTS account_cosmetics_owned (
          supabase_user_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (supabase_user_id, item_id)
        );
      `);

      // Tracks wins already spent on win-gated cosmetics, kept separate from
      // the actual `wins` column on `players` (which is real match history
      // and should never be decremented). Available balance is computed as
      // (lifetime SUM(players.wins) - spent) wherever it's used below.
      await bootstrapClient.query(`
        CREATE TABLE IF NOT EXISTS account_win_spending (
          supabase_user_id TEXT PRIMARY KEY,
          spent INTEGER NOT NULL DEFAULT 0
        );
      `);

      // Security fix: these eight tables are created here at boot, outside the
      // Drizzle schema and outside supabase/migrations, so none of the
      // project's RLS migrations ever touch them. Supabase grants the
      // anon/authenticated PostgREST roles access to public-schema tables
      // by default, so without this they'd be directly readable/writable
      // via the public Supabase REST API using the anon key the client
      // already has (see /api/config) — completely bypassing every
      // getVerifiedSupabaseUserId() check in this file. Every read/write
      // this app actually performs on these tables goes through the
      // backend's own Postgres connection below, not PostgREST, so this
      // does not change any existing behavior in this server.
      const BACKEND_ONLY_TABLES = [
        "daily_streaks", "ratings", "referral_links", "referral_claims",
        "account_activity", "account_credits", "account_syndicate_pass",
        "account_cosmetics_owned", "account_win_spending",
      ];
      for (const table of BACKEND_ONLY_TABLES) {
        await bootstrapClient.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
        await bootstrapClient.query(`REVOKE ALL ON ${table} FROM anon, authenticated;`);
      }
    } finally {
      bootstrapClient.release();
    }
  } catch (e: any) {
    console.error("Reward table bootstrap failed:", e.message);
  }

  // Adds credits to a user's server-side balance and returns the new total.
  // This is the one authoritative wallet all four reward systems pay into.
  // (Defined at module level below, alongside the referral fraud-check helpers.)

  // Auth endpoints
  app.post(api.auth.signup.path, async (req, res) => {
    try {
      const input = api.auth.signup.input.parse(req.body);
      const existing = await storage.getUserByUsername(input.username);
      if (existing) return res.status(400).json({ message: "Username already taken" });

      const user = await storage.createUser({
        username: input.username,
        passwordHash: hashPassword(input.password),
        name: input.name,
        avatar: input.avatar,
        avatarConfig: {},
        wins: 0,
        gamesPlayed: 0,
        achievements: [],
        email: null,
        resetToken: null,
        resetTokenExpires: null,
        totpSecret: null,
        is2FAEnabled: null,
        credits: 0,
        supabaseUserId: null,
      });

      res.status(201).json({
        userId: user.id,
        username: user.username,
        name: user.name,
        avatar: user.avatar,
      });
    } catch (err: any) {
      console.error("Signup error:", err);
      const isNetworkError = err?.message?.includes("EAI_AGAIN") || err?.message?.includes("getaddrinfo") || err?.code === "ECONNREFUSED";
      if (isNetworkError) {
        return res.status(503).json({ message: "Server temporarily unavailable. Please wait a moment and try again." });
      }
      res.status(400).json({ message: err?.message || "Signup failed" });
    }
  });

  app.post(api.auth.login.path, async (req, res) => {
    try {
      const input = api.auth.login.input.parse(req.body);
      const user = await storage.getUserByUsername(input.username);
      if (!user || !verifyPassword(input.password, user.passwordHash)) {
        return res.status(401).json({ message: "Invalid username or password" });
      }
      if (isLegacyPasswordHash(user.passwordHash)) {
        // Password was correct, so we have the plaintext right here — quietly
        // upgrade the stored hash to the new iteration count. Non-fatal if it
        // fails; the account still verifies fine against the old hash either way.
        storage.updateUser(user.id, { passwordHash: hashPassword(input.password) }).catch(() => {});
      }

      if (user.is2FAEnabled) {
        return res.status(200).json({ requires2FA: true, userId: user.id });
      }

      res.json({ userId: user.id, username: user.username, name: user.name, avatar: user.avatar });
    } catch (error: any) {
      const isNetwork = error?.message?.includes("EAI_AGAIN") || error?.message?.includes("getaddrinfo") || error?.code === "ECONNREFUSED";
      if (isNetwork) return res.status(503).json({ message: "Server temporarily unavailable. Please try again shortly." });
      res.status(401).json({ message: "Login failed" });
    }
  });

  app.post("/api/auth/login-2fa", loginLimiter, async (req, res) => {
    try {
      const { username, password, totpCode } = req.body;
      const user = await storage.getUserByUsername(username);
      if (!user || !verifyPassword(password, user.passwordHash)) {
        return res.status(401).json({ message: "Invalid credentials" });
      }
      if (isLegacyPasswordHash(user.passwordHash)) {
        storage.updateUser(user.id, { passwordHash: hashPassword(password) }).catch(() => {});
      }
      if (!user.is2FAEnabled || !user.totpSecret) {
        return res.status(400).json({ message: "2FA not enabled" });
      }

      const { TOTP } = await import("otpauth");
      const totp = new TOTP({ secret: user.totpSecret });
      const isValid = totp.validate({ token: totpCode, window: 1 }) !== null;

      if (!isValid) return res.status(401).json({ message: "Invalid 2FA code" });

      res.json({ userId: user.id, username: user.username, name: user.name, avatar: user.avatar });
    } catch (err: any) {
      const isNetwork = err?.message?.includes("EAI_AGAIN") || err?.message?.includes("getaddrinfo") || err?.code === "ECONNREFUSED";
      if (isNetwork) return res.status(503).json({ message: "Server temporarily unavailable. Please try again shortly." });
      res.status(400).json({ message: err?.message || "2FA login failed" });
    }
  });

  app.post(api.auth.forgotPassword.path, async (req, res) => {
    try {
      const input = api.auth.forgotPassword.input.parse(req.body);
      const user = await storage.getUserByUsername(input.username);
      if (!user) {
        return res.status(200).json({ message: "If this account exists, a reset link has been generated." });
      }

      const token = randomUUID();
      const expires = new Date(Date.now() + 60 * 60 * 1000);

      await storage.updateUser(user.id, { resetToken: token, resetTokenExpires: expires });

      console.log(`[PASSWORD RESET] Token for ${user.username}: ${token}`);

      res.json({ message: "If this account exists, a reset link has been generated.", resetToken: token });
    } catch (err: any) {
      const isNetwork = err?.message?.includes("EAI_AGAIN") || err?.message?.includes("getaddrinfo") || err?.code === "ECONNREFUSED";
      if (isNetwork) return res.status(503).json({ message: "Server temporarily unavailable. Please try again shortly." });
      res.status(400).json({ message: err?.message || "Request failed" });
    }
  });

  app.post(api.auth.resetPassword.path, async (req, res) => {
    try {
      const input = api.auth.resetPassword.input.parse(req.body);
      const user = await storage.getUserByResetToken(input.token);
      if (!user || !user.resetTokenExpires || new Date() > new Date(user.resetTokenExpires)) {
        return res.status(400).json({ message: "Invalid or expired token" });
      }

      await storage.updateUser(user.id, { passwordHash: hashPassword(input.newPassword), resetToken: null, resetTokenExpires: null });

      res.json({ message: "Password updated successfully" });
    } catch (err: any) {
      const isNetwork = err?.message?.includes("EAI_AGAIN") || err?.message?.includes("getaddrinfo") || err?.code === "ECONNREFUSED";
      if (isNetwork) return res.status(503).json({ message: "Server temporarily unavailable. Please try again shortly." });
      res.status(400).json({ message: err?.message || "Reset failed" });
    }
  });

  app.post("/api/auth/2fa/setup", async (req, res) => {
    try {
      // Security fix (#1): was getVerifiedSupabaseUserId — proved the JWT
      // was valid but not that this session had completed 2FA. Since this
      // route resets isEnabled to false whenever it's called, an attacker
      // with just a password JWT could silently disable a victim's existing
      // 2FA by re-running setup. requireVerifiedUser only demands the extra
      // x-mfa-token when the account already has 2FA enabled, so first-time
      // setup (no 2FA yet) is unaffected.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const { supabaseUserId } = auth;

      const { TOTP } = await import("otpauth");
      const secret = new TOTP({
        issuer: "Mafia Game",
        label: supabaseUserId,
        algorithm: "SHA1",
        digits: 6,
        period: 30,
      }).secret.base32;

      const uri = `otpauth://totp/Mafia%20Game:${encodeURIComponent(supabaseUserId)}?secret=${secret}&issuer=Mafia%20Game&algorithm=SHA1&digits=6&period=30`;

      await db.insert(userMfa)
        .values({ supabaseUserId, totpSecret: secret, isEnabled: false, mfaMethod: "totp" })
        .onConflictDoUpdate({
          target: userMfa.supabaseUserId,
          set: { totpSecret: secret, isEnabled: false, mfaMethod: "totp" },
        });

      res.json({ secret, qrCodeUri: uri });
    } catch (err: any) {
      const isNetwork = err?.message?.includes("EAI_AGAIN") || err?.message?.includes("getaddrinfo") || err?.code === "ECONNREFUSED";
      if (isNetwork) return res.status(503).json({ message: "Server temporarily unavailable. Please try again shortly." });
      res.status(400).json({ message: err?.message || "Setup failed" });
    }
  });

  // Feature: Email 2FA option — sends a fresh 6-digit code to the user's email
  // as an alternative to the Authenticator app. Used both for initial setup
  // (to confirm the email) and for each subsequent login.
  app.post("/api/auth/2fa/setup-email", async (req, res) => {
    try {
      // Security fix (#1): same reasoning as /api/auth/2fa/setup above — this
      // route also resets isEnabled to false on every call, so it needs the
      // same requireVerifiedUser gate to stop a password-only attacker from
      // silently disabling an existing 2FA method.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const { supabaseUserId } = auth;
      const { email } = req.body;
      if (!email) return res.status(400).json({ message: "Missing email" });

      const code = generateSixDigitCode();
      const expires = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

      await db.insert(userMfa)
        .values({ supabaseUserId, mfaMethod: "email", mfaEmail: email, emailCode: code, emailCodeExpires: expires, isEnabled: false })
        .onConflictDoUpdate({
          target: userMfa.supabaseUserId,
          set: { mfaMethod: "email", mfaEmail: email, emailCode: code, emailCodeExpires: expires, isEnabled: false },
        });

      await sendEmail(email, "Your Mafia Verse verification code", build2FAEmailHtml(code));

      res.json({ sent: true });
    } catch (err: any) {
      const isNetwork = err?.message?.includes("EAI_AGAIN") || err?.message?.includes("getaddrinfo") || err?.code === "ECONNREFUSED";
      if (isNetwork) return res.status(503).json({ message: "Server temporarily unavailable. Please try again shortly." });
      res.status(400).json({ message: err?.message || "Could not send verification email" });
    }
  });

  // Sends a fresh login-time code to an already-configured email-2FA user.
  // TOTP users don't need this — their app generates codes on its own.
  app.post("/api/auth/2fa/send-login-code", twoFaVerifyLimiter, async (req, res) => {
    try {
      const supabaseUserId = await getVerifiedSupabaseUserId(req);
      if (!supabaseUserId) return res.status(401).json({ message: "Not authenticated" });

      const [mfa] = await db.select().from(userMfa).where(eq(userMfa.supabaseUserId, supabaseUserId));
      if (!mfa || mfa.mfaMethod !== "email" || !mfa.mfaEmail) {
        return res.status(400).json({ message: "Email 2FA not set up for this account" });
      }

      const code = generateSixDigitCode();
      const expires = new Date(Date.now() + 10 * 60 * 1000);
      await db.update(userMfa).set({ emailCode: code, emailCodeExpires: expires }).where(eq(userMfa.supabaseUserId, supabaseUserId));

      await sendEmail(mfa.mfaEmail, "Your Mafia Verse verification code", build2FAEmailHtml(code));
      res.json({ sent: true });
    } catch (err: any) {
      const isNetwork = err?.message?.includes("EAI_AGAIN") || err?.message?.includes("getaddrinfo") || err?.code === "ECONNREFUSED";
      if (isNetwork) return res.status(503).json({ message: "Server temporarily unavailable. Please try again shortly." });
      res.status(400).json({ message: err?.message || "Could not send verification email" });
    }
  });

  app.post("/api/auth/2fa/verify", twoFaVerifyLimiter, async (req, res) => {
    try {
      const supabaseUserId = await getVerifiedSupabaseUserId(req);
      if (!supabaseUserId) return res.status(401).json({ message: "Not authenticated" });
      const { code } = req.body;
      if (!code) return res.status(400).json({ message: "Missing code" });

      const [mfa] = await db.select().from(userMfa).where(eq(userMfa.supabaseUserId, supabaseUserId));
      if (!mfa) {
        return res.status(400).json({ message: "2FA not set up" });
      }

      if (mfa.mfaMethod === "email") {
        if (!mfa.emailCode || !mfa.emailCodeExpires) {
          return res.status(400).json({ message: "No pending verification code. Request a new one." });
        }
        if (new Date() > new Date(mfa.emailCodeExpires)) {
          return res.status(400).json({ message: "Code expired. Request a new one." });
        }
        if (mfa.emailCode !== code) {
          return res.status(400).json({ message: "Invalid code" });
        }
        // Clear the used code so it can't be replayed, then mark enabled
        await db.update(userMfa).set({ isEnabled: true, emailCode: null, emailCodeExpires: null }).where(eq(userMfa.supabaseUserId, supabaseUserId));
        return res.json({ enabled: true, mfaToken: mintMfaToken(supabaseUserId) });
      }

      // Default / "totp" path
      if (!mfa.totpSecret) {
        return res.status(400).json({ message: "2FA not set up" });
      }
      const { TOTP } = await import("otpauth");
      const totp = new TOTP({ secret: mfa.totpSecret });
      const isValid = totp.validate({ token: code, window: 1 }) !== null;

      if (!isValid) return res.status(400).json({ message: "Invalid code" });

      await db.update(userMfa).set({ isEnabled: true }).where(eq(userMfa.supabaseUserId, supabaseUserId));
      res.json({ enabled: true, mfaToken: mintMfaToken(supabaseUserId) });
    } catch (err: any) {
      const isNetwork = err?.message?.includes("EAI_AGAIN") || err?.message?.includes("getaddrinfo") || err?.code === "ECONNREFUSED";
      if (isNetwork) return res.status(503).json({ message: "Server temporarily unavailable. Please try again shortly." });
      res.status(400).json({ message: err?.message || "Verification failed" });
    }
  });

  app.get("/api/auth/2fa/status", async (req, res) => {
    try {
      const supabaseUserId = await getVerifiedSupabaseUserId(req);
      if (!supabaseUserId) return res.status(401).json({ message: "Not authenticated" });
      const [mfa] = await db.select().from(userMfa).where(eq(userMfa.supabaseUserId, supabaseUserId));
      res.json({ isEnabled: mfa?.isEnabled ?? false, method: mfa?.mfaMethod ?? "totp" });
    } catch (err: any) {
      res.status(400).json({ message: err?.message || "Status check failed" });
    }
  });

  app.post("/api/auth/2fa/disable", async (req, res) => {
    try {
      // Security fix (#1): the highest-value target in this batch — was
      // getVerifiedSupabaseUserId, which only proves the password was
      // correct. requireVerifiedUser additionally demands a valid
      // x-mfa-token for any account with 2FA enabled, so a stolen/leaked
      // password JWT alone can no longer turn off 2FA.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const { supabaseUserId } = auth;

      await db.update(userMfa).set({ isEnabled: false, totpSecret: null, mfaMethod: "totp", mfaEmail: null, emailCode: null, emailCodeExpires: null }).where(eq(userMfa.supabaseUserId, supabaseUserId));
      res.json({ disabled: true });
    } catch (err: any) {
      const isNetwork = err?.message?.includes("EAI_AGAIN") || err?.message?.includes("getaddrinfo") || err?.code === "ECONNREFUSED";
      if (isNetwork) return res.status(503).json({ message: "Server temporarily unavailable. Please try again shortly." });
      res.status(400).json({ message: err?.message || "Disable failed" });
    }
  });

  app.get("/api/auth/me", async (req, res) => {
    try {
      const userId = req.query.userId;
      if (!userId) return res.status(401).json({ message: "Not authenticated" });
      const user = await storage.getUserById(Number(userId));
      if (!user) return res.status(404).json({ message: "User not found" });
      res.json({ userId: user.id, username: user.username, name: user.name, avatar: user.avatar, is2FAEnabled: user.is2FAEnabled });
    } catch (err: any) {
      const isNetwork = err?.message?.includes("EAI_AGAIN") || err?.message?.includes("getaddrinfo") || err?.code === "ECONNREFUSED";
      if (isNetwork) return res.status(503).json({ message: "Server temporarily unavailable." });
      res.status(400).json({ message: err?.message || "Failed to fetch user" });
    }
  });

  app.post(api.rooms.create.path, roomCreateLimiter, async (req, res) => {
    try {
      const input = api.rooms.create.input.parse(req.body);
      const s = input.settings as any;
      const totalRoles = (s.mafiaCount || 0) + (s.detectiveCount || 0) + (s.doctorCount || 0) + (s.civilianCount || 0)
        + (s.bodyguardCount || 0) + (s.vigilanteCount || 0) + (s.mayorCount || 0) + (s.jesterCount || 0);
      if ((s.mafiaCount || 0) < 1) {
        return res.status(400).json({ message: "You need at least 1 Mafia to start a game." });
      }
      if ((s.civilianCount || 0) < 1) {
        return res.status(400).json({ message: "You need at least 1 Civilian to start a game." });
      }
      const totalSpecialRoles = (s.mafiaCount || 0) + (s.detectiveCount || 0) + (s.doctorCount || 0)
        + (s.bodyguardCount || 0) + (s.vigilanteCount || 0) + (s.mayorCount || 0) + (s.jesterCount || 0);
      if (totalSpecialRoles > MAX_SPECIAL_ROLES) {
        return res.status(400).json({ message: `Too many special roles — max ${MAX_SPECIAL_ROLES}, to keep large games fair.` });
      }
      if (totalRoles > MAX_PLAYERS_PER_ROOM) {
        return res.status(400).json({ message: `Too many people — rooms cap out at ${MAX_PLAYERS_PER_ROOM} players.` });
      }
      const room = await storage.createRoom({
        ...input.settings,
        // Public/Private choice from the Create tab. An unlisted room is still
        // joinable by code, it just never appears in the public browser or
        // Quick Match.
        unlisted: (req.body as any)?.settings?.unlisted === true,
        // Hard floors — belt-and-suspenders alongside the zod .min() checks
        // above, in case this endpoint is ever hit directly (bypassing the
        // validated client). Matches the same 10s discussion / 5s
        // voting+night-action floors enforced on in-room settings updates.
        phaseDuration: Math.max(5, input.settings.phaseDuration ?? 30),
        discussionDuration: Math.max(10, (input.settings as any).discussionDuration ?? input.settings.phaseDuration ?? 30),
        mafiaDuration: Math.max(5, input.settings.mafiaDuration ?? 15),
        doctorDuration: Math.max(5, input.settings.doctorDuration ?? 15),
        detectiveDuration: Math.max(5, input.settings.detectiveDuration ?? 15),
        bodyguardDuration: Math.max(5, input.settings.bodyguardDuration ?? 15),
        vigilanteDuration: Math.max(5, input.settings.vigilanteDuration ?? 15),
      } as any);

      const sessionId = randomUUID();
      // Security fix (#4): was trusting `input.supabaseUserId` straight from
      // the client body with no Authorization check. That value later feeds
      // account_activity and referral-claim resolution (finalizeGameEnd),
      // so anyone could spoof another account's UUID onto a player in the
      // room and corrupt that account's activity/referral state. Now
      // derived from the verified bearer token if present — guests
      // (no token) still get a normal anonymous player with a null id.
      const verifiedSupabaseUserId = await getVerifiedSupabaseUserId(req);
      const player = await storage.createPlayer({
        roomId: room.id,
        name: input.name,
        avatar: input.avatar,
        avatarConfig: (input as any).avatarConfig || {},
        role: null,
        isAlive: true,
        isHost: true,
        sessionId,
        supabaseUserId: verifiedSupabaseUserId,
        isSpectator: false,
        isBot: false,
        isReady: false,
        wins: 0,
        gamesPlayed: 0,
        achievements: [],
        gameHistory: [],
        credits: 0,
      });

      // Feature: Pre-game ready-up lobby — bots no longer auto-fill the
      // instant a room is created. The room now waits in the lobby for
      // real players to ready up (see the ready_toggle/start_now WS
      // handlers below); instant-bot-fill only kicks in as the fallback
      // once the host hits "Start Now" or the ready-up grace period ends.
      res.status(201).json({ code: room.code, playerId: player.id, sessionId });
    } catch (err: any) {
      console.error("POST /api/rooms failed:", err);
      const isNetwork = err?.message?.includes("EAI_AGAIN") || err?.message?.includes("getaddrinfo") || err?.code === "ECONNREFUSED";
      if (isNetwork) return res.status(503).json({ message: "Server temporarily unavailable. Please wait a moment and try again." });
      if (err instanceof z.ZodError) res.status(400).json({ message: err.errors[0].message });
      else res.status(500).json({ message: err?.message || "Internal server error" });
    }
  });

  app.post(api.rooms.join.path, roomJoinLimiter, async (req, res) => {
    try {
      const input = api.rooms.join.input.parse(req.body);
      const room = await storage.getRoomByCode(input.code);
      if (!room) return res.status(404).json({ message: "Room not found" });

      const players = await storage.getPlayersInRoom(room.id);
      if (players.length >= MAX_PLAYERS_PER_ROOM) {
        return res.status(400).json({ message: `Room is full (max ${MAX_PLAYERS_PER_ROOM} players).` });
      }
      const sessionId = randomUUID();
      // Feature: deliberate "Join as Spectator" — a player is a spectator
      // either because the game already started (existing behavior) OR
      // because they explicitly chose to watch via the Home join form's
      // toggle. Once a room is in progress this is moot (isSpectator would
      // already be true), so the flag only actually changes anything for a
      // still-in-lobby room.
      const isSpectator = room.status !== "lobby" || input.asSpectator === true;

      // Security fix (#4): same reasoning as room creation above.
      const verifiedSupabaseUserId = await getVerifiedSupabaseUserId(req);

      // Feature: Private lobbies — the room code alone isn't enough to join
      // if the host marked it private. Only the host reconnecting or an
      // invited friend gets in; everyone else needs an actual invite, not
      // just a leaked/guessed code. Requires being signed in, since there's
      // no other stable identity to check against invitedSupabaseUserIds.
      const roomSettings = room.settings as any;
      if (roomSettings?.isPrivate) {
        const invited: string[] = Array.isArray(roomSettings.invitedSupabaseUserIds) ? roomSettings.invitedSupabaseUserIds : [];
        const alreadyInRoom = verifiedSupabaseUserId && players.some((p: Player) => p.supabaseUserId === verifiedSupabaseUserId);
        const isInvited = verifiedSupabaseUserId && invited.includes(verifiedSupabaseUserId);
        if (!alreadyInRoom && !isInvited) {
          return res.status(403).json({ message: "This is a private lobby. Ask the host for an invite." });
        }
      }

      const player = await storage.createPlayer({
        roomId: room.id,
        name: input.name,
        avatar: input.avatar,
        avatarConfig: (input as any).avatarConfig || {},
        role: null,
        isAlive: !isSpectator,
        isHost: players.length === 0,
        sessionId,
        supabaseUserId: verifiedSupabaseUserId,
        isSpectator,
        spectatorNoSpoilers: isSpectator && (input as any).noSpoilers === true,
        isBot: false,
        isReady: false,
        wins: 0,
        gamesPlayed: 0,
        achievements: [],
        gameHistory: [],
        credits: 0,
      });

      res.json({ code: room.code, playerId: player.id, sessionId });

      // No auto-fill here either (see the comment in room creation above) —
      // just make sure everyone already in the lobby sees the new joiner.
      broadcastState(room.id);
    } catch (err: any) {
      const isNetwork = err?.message?.includes("EAI_AGAIN") || err?.message?.includes("getaddrinfo") || err?.code === "ECONNREFUSED";
      if (isNetwork) return res.status(503).json({ message: "Server temporarily unavailable. Please wait a moment and try again." });
      if (err instanceof z.ZodError) res.status(400).json({ message: err.errors[0].message });
      else res.status(500).json({ message: "Internal server error" });
    }
  });

  // Feature: public room browser. Deliberately unauthenticated (like the
  // recap-by-shareId route) — browsing what's open is meant to be as easy
  // as looking at a lobby list in any other party game, no sign-in wall.
  app.get("/api/rooms/public", roomLookupLimiter, async (_req, res) => {
    try {
      const openRooms = await storage.getOpenPublicRooms();
      res.json({
        rooms: openRooms.map(({ room, playerCount }) => {
          const s = (room.settings as any) || {};
          return {
            code: room.code,
            roomName: s.roomName || null,
            // Normalized to exactly 'lobby' | 'in-progress' — the browser UI
            // only ever needs to draw that binary distinction (joinable vs.
            // spectate-only), not the underlying day/night/voting phase.
            status: room.status === "lobby" ? "lobby" : "in-progress",
            // True for a bot-only game still waiting for its first spectator:
            // joining it means watching from the very first phase.
            freshStart: seedHeldRooms.has(room.id),
            playerCount,
            maxPlayers: MAX_PLAYERS_PER_ROOM,
            // Feature: role composition preview. Lets the room browser show
            // exactly which roles exist in this game (and how many of
            // each) before joining — what you'd actually get is still
            // random among whichever roles are left unfilled, but seeing
            // the full mix (e.g. "has a Jester") is what the browser needs.
            roles: {
              mafia: s.mafiaCount || 0,
              detective: s.detectiveCount || 0,
              doctor: s.doctorCount || 0,
              bodyguard: s.bodyguardCount || 0,
              vigilante: s.vigilanteCount || 0,
              mayor: s.mayorCount || 0,
              jester: s.jesterCount || 0,
              civilian: s.civilianCount || 0,
            },
          };
        }),
      });
    } catch (err) {
      console.error("GET /api/rooms/public error:", err);
      res.status(500).json({ message: "Failed to load open rooms." });
    }
  });

  // Feature: Quick Match. Finds the oldest open public lobby with a free
  // seat and joins it; if none exist, creates a brand-new public room
  // (same default role counts Home.tsx's own create-room form starts with)
  // with this player as host. Either way returns the same {code, playerId,
  // sessionId} shape room creation does, so the client can reuse its
  // existing "just joined, now navigate to the room" flow without a
  // separate response shape to handle.
  app.post("/api/rooms/quick-match", roomJoinLimiter, async (req, res) => {
    try {
      const name = typeof req.body?.name === "string" ? req.body.name.slice(0, 40) : "Player";
      const avatar = typeof req.body?.avatar === "string" ? req.body.avatar : "🙂";
      const avatarConfig = req.body?.avatarConfig || {};
      const verifiedSupabaseUserId = await getVerifiedSupabaseUserId(req);

      let room = await storage.findQuickMatchRoom();
      let isHost = false;
      if (!room) {
        room = await storage.createRoom({
          // Varied per-room mix (1 mafia + 1-2 random specials + civilians
          // filling the rest, see generateQuickMatchRoleMix) instead of the
          // old fixed 9-role composition every auto-created room used to
          // share — see AUTO_FILL_TARGET_SIZE for the total seat count.
          ...generateQuickMatchRoleMix(),
          phaseDuration: 30, discussionDuration: 30, mafiaDuration: 15, doctorDuration: 15, detectiveDuration: 15,
          bodyguardDuration: 15, vigilanteDuration: 15,
          roomName: `${name}'s Quick Match`,
          isPrivate: false,
        } as any);
        isHost = true;
      }

      const existingPlayers = await storage.getPlayersInRoom(room.id);
      if (existingPlayers.length >= MAX_PLAYERS_PER_ROOM) {
        return res.status(409).json({ message: "That room just filled up — try again." });
      }

      const sessionId = randomUUID();
      const player = await storage.createPlayer({
        roomId: room.id,
        name,
        avatar,
        avatarConfig,
        role: null,
        isAlive: room.status === "lobby",
        isHost: isHost || existingPlayers.length === 0,
        sessionId,
        supabaseUserId: verifiedSupabaseUserId,
        isSpectator: room.status !== "lobby",
        isBot: false,
        isReady: false,
        wins: 0,
        gamesPlayed: 0,
        achievements: [],
        gameHistory: [],
        credits: 0,
      });

      res.json({ code: room.code, playerId: player.id, sessionId });
      broadcastState(room.id);
    } catch (err: any) {
      console.error("POST /api/rooms/quick-match error:", err);
      res.status(500).json({ message: "Quick Match failed. Please try again." });
    }
  });

  app.get(api.rooms.get.path, roomLookupLimiter, async (req, res) => {
    try {
      const code = (req.params as any).code as string;
      if (!code) return res.status(400).json({ message: "Room code required" });

      const room = await storage.getRoomByCode(code);
      if (!room) return res.status(404).json({ message: "Room not found" });

      const players = await attachTitleTiers(await storage.getPlayersInRoom(room.id));
      const messages = await storage.getMessagesByRoom(room.id);

      // Security fix (#5): this used to return raw `players` (including the
      // `role` field for every player, alive or dead, regardless of who was
      // asking) and raw `messages` (including mafia-only and graveyard-only
      // chat) to ANY caller with no auth and no session check — room codes
      // are only 4 letters, so this was enumerable. The WebSocket path
      // (broadcastState, above) already redacts both correctly per-player;
      // this mirrors that same logic here, keyed on a `sessionId` query
      // param that must belong to an actual player in this room. No valid
      // session = treated as an outside observer: every role hidden, no
      // private chat at all (not even the lobby/ended-game exemptions).
      const requestedSessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : null;
      const me = requestedSessionId ? players.find((p: Player) => p.sessionId === requestedSessionId) ?? null : null;

      const roleSanitizedPlayers = players.map((p: Player) => {
        if (room.status === 'lobby' || room.status === 'ended') return p;
        if (me?.id === p.id) return p;
        // Feature: no-spoiler spectator link — see the identical comment in
        // broadcastState above for the full reasoning.
        if (me && !me.isAlive && !(me.isSpectator && (me as any).spectatorNoSpoilers)) return p;
        if (!p.isAlive) {
          return (room.settings as any).showRoleReveal !== false ? p : { ...p, role: 'unknown' };
        }
        if (me?.role && me.role !== 'civilian' && p.role === me.role) return p;
        return { ...p, role: 'unknown' };
      });
      // Security fix (#8): see redactPrivateFields' definition for the full
      // reasoning — same sessionId/supabaseUserId leak existed here too.
      const sanitizedPlayers = redactPrivateFields(roleSanitizedPlayers, me?.id);

      // Graveyard chat: same rule as broadcastState above — visible during
      // play only to real dead players (never to a spectator of either
      // kind), and to everyone once room.status is 'ended'. Mafia chat
      // never reopens post-game.
      const visibleMessages = messages.filter((m: Message) => {
        if ((m as any).isSpectator) return room.status === 'ended' || (!!me && !me.isAlive && !me.isSpectator);
        if ((m as any).isMafiaChat) return !!me && me.isAlive && me.role === 'mafia';
        return true;
      });

      res.json({ room, players: sanitizedPlayers, messages: visibleMessages, me, messageReactions: messageReactionsByRoom.get(room.id) || {} });
    } catch (err) {
      console.error("GET room error", err);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  // Keep the public browser / Quick Match stocked with bot games (set
  // DISABLE_SEED_ROOMS=1 to turn this off).
  if (process.env.DISABLE_SEED_ROOMS !== "1") {
    setTimeout(() => { void topUpSeedRooms(wss, storage, roomClients, clients, gameActions); }, 5000);
    setInterval(() => { void topUpSeedRooms(wss, storage, roomClients, clients, gameActions); }, SEED_CHECK_INTERVAL_MS);
  }

  wss.on('connection', (ws) => {
    let mySessionId: string | null = null;
    let myRoomId: number | null = null;

    ws.on('message', async (data) => {
      try {
        const msg = JSON.parse(data.toString());
        console.log("WS MESSAGE:", msg.type, msg.payload?.type || msg.payload?.content?.substring(0, 50) || "");

        if (msg.type === WS_EVENTS.JOIN) {
          const { code, sessionId } = msg.payload;
          const room = await storage.getRoomByCode(code);
          if (!room) return;
          const players = await storage.getPlayersInRoom(room.id);
          const player = players.find((p: Player) => p.sessionId === sessionId);
          if (!player) return;

          mySessionId = sessionId;
          myRoomId = room.id;
          clients.set(sessionId, ws);
          if (!roomClients.has(room.id)) roomClients.set(room.id, new Set());
          roomClients.get(room.id)!.add(sessionId);
          // First spectator in a held bot-only game: start its clock once the
          // spectator intro has finished. lastUpdated is pushed into the
          // future first so the very first state they receive already shows
          // the full, un-started first phase.
          if (player.isSpectator && seedHeldRooms.has(room.id)) {
            seedHeldRooms.delete(room.id);
            const heldRoomId = room.id;
            const heldFirstPhase = room.phase as string;
            await storage.updateRoom(heldRoomId, { lastUpdated: new Date(Date.now() + SEED_INTRO_MS) });
            setTimeout(() => { void beginTurnOnePhaseClock(heldRoomId, wss, storage, roomClients, clients, gameActions, heldFirstPhase); }, SEED_INTRO_MS);
            // Replace the consumed game with a fresh one for the next spectator.
            setTimeout(() => { void topUpSeedRooms(wss, storage, roomClients, clients, gameActions); }, 1500);
          }
          broadcastState(room.id);
        }

        if (msg.type === WS_EVENTS.START_GAME) {
          if (!myRoomId || !mySessionId) return;
          const players = await storage.getPlayersInRoom(myRoomId);
          const me = players.find((p: Player) => p.sessionId === mySessionId);
          if (!me?.isHost) return;

          const room = await storage.getRoom(myRoomId);
          if (room?.status !== 'lobby') return;

          if (players.length < 6) {
            ws.send(JSON.stringify({ type: WS_EVENTS.ERROR, payload: { message: "Minimum 6 players required." } }));
            return;
          }

          // Manual host-triggered start (e.g. everyone's already in without
          // going through ready-up) — cancel any ready-up grace period so it
          // can't also fire and double-start the game, then share the same
          // role-assignment/first-night path as the ready-up flow.
          clearReadyTimer(myRoomId);
          await beginGame(myRoomId, wss, storage, roomClients, clients, gameActions);
        }

        if (msg.type === WS_EVENTS.ACTION) {
           console.log("ACTION HANDLER ENTERED, payload:", msg.payload);
           if (!myRoomId || !mySessionId) {
             console.log("BLOCKED: myRoomId or mySessionId missing", { myRoomId, mySessionId });
             return;
           }
           const action = msg.payload as GameAction;
           const players = await storage.getPlayersInRoom(myRoomId);
           const me = players.find((p: Player) => p.sessionId === mySessionId);
           const room = await storage.getRoom(myRoomId);
           console.log("ACTION LOOKUP:", { actionType: action.type, meExists: !!me, roomExists: !!room });
           if (!me || !room) {
             console.log("BLOCKED: me or room missing");
             return;
           }

           const actions = gameActions.get(myRoomId) || { votes: new Map(), mafiaKills: new Map(), doctorSaves: new Map(), detectiveChecks: new Map(), guards: new Map(), shots: new Map() };

           if (action.type === 'chat') {
             console.log("CHAT ACTION received:", { content: (action as any).content, myRoomId, meId: me?.id, meExists: !!me, meAlive: me?.isAlive });
             if ((action as any).content && (action as any).content.trim() && myRoomId && me) {
               try {
                 // A player can only send to the mafia channel if they're
                 // actually alive mafia — never trust the client's claim.
                 const requestedChannel = (action as any).channel;
                 const isMafiaChat = requestedChannel === 'mafia' && me.isAlive && me.role === 'mafia';
                 // Dead players can still talk to each other in the graveyard —
                 // their messages are tagged isSpectator so broadcastState can
                 // hide them from players who are still alive in the game.
                 console.log("CREATING MESSAGE:", { roomId: myRoomId, playerId: me.id, content: (action as any).content });
                 await storage.createMessage({ 
                   roomId: myRoomId, 
                   playerId: me.id, 
                   playerName: me.name, 
                   content: (action as any).content.trim(),
                   isSpectator: !me.isAlive,
                   isMafiaChat,
                 } as any);
                 console.log("MESSAGE CREATED SUCCESSFULLY");
                 bumpActivity(myRoomId, me.id, "messages");
                 if (me.isAlive && !isMafiaChat) await respondToHumanChat(myRoomId, (action as any).content.trim(), storage);

                 // "you select X" / "I pick X" commands, only meaningful
                 // during the actual mafia night phase.
                 if (isMafiaChat && room.phase === 'mafia' && room.status === 'night') {
                   const nonMafiaAlive = players.filter((p: Player) => p.isAlive && p.role !== 'mafia');
                   const parsed = parseMafiaChatCommand((action as any).content.trim(), nonMafiaAlive);
                   if (parsed) {
                     const hint = mafiaChatHints.get(myRoomId) || { avoidTargets: new Set<number>() };
                     const freshActions = gameActions.get(myRoomId) || actions;
                     const mafiaBots = players.filter((p: Player) => p.isBot && p.isAlive && p.role === 'mafia');

                     if (parsed.kind === 'command') {
                       hint.commandTarget = parsed.targetId;
                       for (const bot of mafiaBots) {
                         freshActions.mafiaKills.set(bot.id, parsed.targetId);
                       }
                     } else {
                       hint.avoidTargets.add(parsed.targetId);
                       // If a bot already locked onto the target the human
                       // just claimed, redirect it to someone else instead.
                       const alternatives = nonMafiaAlive.filter((p: Player) => p.id !== parsed.targetId && !hint.avoidTargets.has(p.id));
                       for (const bot of mafiaBots) {
                         if (freshActions.mafiaKills.get(bot.id) === parsed.targetId) {
                           const pool = alternatives.length > 0 ? alternatives : nonMafiaAlive.filter((p: Player) => p.id !== parsed.targetId);
                           if (pool.length > 0) freshActions.mafiaKills.set(bot.id, pool[Math.floor(Math.random() * pool.length)].id);
                           else freshActions.mafiaKills.delete(bot.id);
                         }
                       }
                     }
                     mafiaChatHints.set(myRoomId, hint);
                     gameActions.set(myRoomId, freshActions);

                     const targetPlayer = nonMafiaAlive.find((p: Player) => p.id === parsed.targetId);
                     if (targetPlayer) {
                       const cmdLang = normalizeLang((room.settings as any)?.language);
                       await storage.createMessage({
                         roomId: myRoomId, playerId: 0, playerName: sysName(cmdLang),
                         content: sysMsg(parsed.kind === 'command' ? "mafiaCommandAcknowledged" : "mafiaAvoidAcknowledged", cmdLang, { name: targetPlayer.name }),
                         isMafiaChat: true,
                       } as any);
                       ws.send(JSON.stringify({
                         type: 'notification',
                         payload: {
                           title: sysMsg(parsed.kind === 'command' ? "mafiaCommandToastTitle" : "mafiaAvoidToastTitle", cmdLang),
                           body: sysMsg(parsed.kind === 'command' ? "mafiaCommandAcknowledged" : "mafiaAvoidAcknowledged", cmdLang, { name: targetPlayer.name }),
                         },
                       }));
                     }

                     if (haveAllRoleHoldersActed(players, 'mafia', freshActions.mafiaKills)) {
                       if (phaseTimers.has(myRoomId)) { clearTimeout(phaseTimers.get(myRoomId)); phaseTimers.delete(myRoomId); }
                       await advancePhase(myRoomId, wss, storage, roomClients, clients, gameActions);
                       return;
                     }
                   }
                 }

                 broadcastState(myRoomId);
               } catch (err) {
                 console.error("Error creating message", err);
                 const chatLang = normalizeLang((room.settings as any)?.language);
                 ws.send(JSON.stringify({ type: 'notification', payload: { title: sysMsg("chatErrorTitle", chatLang), body: sysMsg("chatErrorBody", chatLang) } }));
               }
             }
             return;
           }

           if (action.type === 'ready_toggle') {
             // Spectators (whether auto-assigned or deliberately joined via
             // the Home "Join as Spectator" toggle) aren't playing, so they
             // shouldn't be able to ready up, and must not count toward
             // "is everyone ready" below — otherwise a lobby with a
             // spectator in it could never auto-start.
             if (room.status !== 'lobby' || me.isBot || me.isSpectator) return;

             const newReady = !me.isReady;
             await storage.updatePlayer(me.id, { isReady: newReady });

             const refreshedPlayers = await storage.getPlayersInRoom(myRoomId);
             const connectedHumans = refreshedPlayers.filter((p: Player) =>
               !p.isBot && !p.isSpectator && clients.get(p.sessionId)?.readyState === WebSocket.OPEN
             );
             const allReady = connectedHumans.length > 0 && connectedHumans.every((p: Player) => p.isReady);

             // Any change re-evaluates the grace period from scratch — un-readying
             // (or someone new joining/leaving) always cancels a running countdown.
             clearReadyTimer(myRoomId);
             if (allReady) {
               readyDeadlines.set(myRoomId, Date.now() + READY_GRACE_PERIOD_MS);
               readyTimers.set(myRoomId, setTimeout(() => {
                 void tryStartGame(myRoomId!, wss, storage, roomClients, clients, gameActions);
               }, READY_GRACE_PERIOD_MS));
             }
             broadcastState(myRoomId);
             return;
           }

           if (action.type === 'start_now') {
             if (!me.isHost) {
               ws.send(JSON.stringify({ type: WS_EVENTS.ERROR, payload: { message: "Only the host can start now." } }));
               return;
             }
             if (room.status !== 'lobby') return;
             // tryStartGame clears the grace-period timer itself and guards
             // against a timer that fires in the same tick as this click —
             // whichever gets there first wins, the other is a no-op.
             void tryStartGame(myRoomId, wss, storage, roomClients, clients, gameActions);
             return;
           }

           if (action.type === 'add_bots' && me.isHost) {
             const { added, cappedAtMax } = await fillWithBots(myRoomId, storage);
             if (cappedAtMax) {
               ws.send(JSON.stringify({ type: WS_EVENTS.ERROR, payload: { message: `You can only play with ${MAX_BOTS_PER_ROOM} bots at a time per room.` } }));
             }
             if (added > 0) broadcastState(myRoomId);
             return;
           }

           if (action.type === 'remove_bot' && me.isHost) {
             const bot = players.find((p: Player) => p.id === action.playerId && p.isBot);
             if (bot) { await storage.deletePlayer(bot.id); broadcastState(myRoomId); }
             return;
           }

           if (action.type === 'update_settings' && me.isHost) {
             if (room.status !== 'lobby') {
               ws.send(JSON.stringify({ type: WS_EVENTS.ERROR, payload: { message: "Settings can only be changed in the lobby." } }));
               return;
             }
             const incoming = (action as any).settings || {};
             // Hard floors so a host can't zero out a phase and freeze/crash
             // the game: 10s minimum for discussion, 5s minimum for voting
             // and every night-action phase (mafia/doctor/detective/
             // bodyguard/vigilante). `min` defaults to 0 for role counts.
             const clampInt = (val: any, fallback: number, min = 0) => {
               const n = parseInt(val, 10);
               if (!Number.isFinite(n)) return Math.max(min, fallback);
               return Math.max(min, n);
             };
             const current = room.settings as any;
             const mafiaCount = clampInt(incoming.mafiaCount, current.mafiaCount);
             const detectiveCount = clampInt(incoming.detectiveCount, current.detectiveCount);
             const doctorCount = clampInt(incoming.doctorCount, current.doctorCount);
             const civilianCount = clampInt(incoming.civilianCount, current.civilianCount);
             const bodyguardCount = clampInt(incoming.bodyguardCount, current.bodyguardCount || 0);
             const vigilanteCount = clampInt(incoming.vigilanteCount, current.vigilanteCount || 0);
             const mayorCount = clampInt(incoming.mayorCount, current.mayorCount || 0);
             const jesterCount = clampInt(incoming.jesterCount, current.jesterCount || 0);

             // Leave room for at least one civilian so the special roles don't outnumber
             // everyone else and break voting.
             const totalSpecialRoles = mafiaCount + detectiveCount + doctorCount + bodyguardCount + vigilanteCount + mayorCount + jesterCount;
             if (mafiaCount < 1) {
               ws.send(JSON.stringify({ type: WS_EVENTS.ERROR, payload: { message: "You need at least 1 Mafia." } }));
               return;
             }
             if (civilianCount < 1) {
               ws.send(JSON.stringify({ type: WS_EVENTS.ERROR, payload: { message: "You need at least 1 Civilian." } }));
               return;
             }
             if (totalSpecialRoles > MAX_SPECIAL_ROLES) {
               ws.send(JSON.stringify({ type: WS_EVENTS.ERROR, payload: { message: `Too many special roles — max ${MAX_SPECIAL_ROLES}, to keep large games fair.` } }));
               return;
             }
             if (totalSpecialRoles >= players.length) {
               ws.send(JSON.stringify({ type: WS_EVENTS.ERROR, payload: { message: "Too many special roles for the current player count." } }));
               return;
             }

             const newSettings = {
               ...current,
               mafiaCount, detectiveCount, doctorCount, civilianCount,
               bodyguardCount, vigilanteCount, mayorCount, jesterCount,
               phaseDuration: clampInt(incoming.phaseDuration, current.phaseDuration, 5),
               discussionDuration: clampInt(incoming.discussionDuration, current.discussionDuration ?? current.phaseDuration, 10),
               mafiaDuration: clampInt(incoming.mafiaDuration, current.mafiaDuration, 5),
               doctorDuration: clampInt(incoming.doctorDuration, current.doctorDuration, 5),
               detectiveDuration: clampInt(incoming.detectiveDuration, current.detectiveDuration, 5),
               bodyguardDuration: clampInt(incoming.bodyguardDuration, current.bodyguardDuration || 15, 5),
               vigilanteDuration: clampInt(incoming.vigilanteDuration, current.vigilanteDuration || 15, 5),
               showVoteResults: incoming.showVoteResults ?? current.showVoteResults,
               showRoleReveal: incoming.showRoleReveal ?? current.showRoleReveal,
               // Feature: Bot personality. Only ever previously settable at
               // room creation — this lets the host change it later from
               // the same in-room settings panel that already edits every
               // other field here.
               botPersonality: incoming.botPersonality ?? current.botPersonality,
               // Feature: Private lobbies — host can flip this from the
               // in-room settings panel too, not just at creation.
               // invitedSupabaseUserIds is intentionally left untouched here
               // (managed only via POST /api/rooms/:code/invite) so this
               // can't be used to clear out already-sent invites.
               isPrivate: incoming.isPrivate ?? current.isPrivate ?? false,
               // Keep the Public/Private (unlisted) choice when settings are edited.
               unlisted: current.unlisted === true,
             };
             await storage.updateRoom(myRoomId, { settings: newSettings } as any);
             broadcastState(myRoomId);
             return;
           }

           if (action.type === 'replay') {
             if (!me.isHost) {
               ws.send(JSON.stringify({ type: WS_EVENTS.ERROR, payload: { message: "Only the host can start a rematch." } }));
               return;
             }
             const currentRoom = await storage.getRoom(myRoomId);
             if (currentRoom?.status !== 'ended') return;

             // Previously this silently did nothing if too few real players
             // remained, leaving the host stuck staring at the Game Over
             // screen with no feedback. Check who from the finished match is
             // actually still connected and fail with a clear, specific
             // reason instead — never the generic "Connection Lost" toast,
             // since the connection itself is fine here.
             const connectedRealPlayers = players.filter((p: Player) => !p.isBot && clients.get(p.sessionId)?.readyState === WebSocket.OPEN);
             if (connectedRealPlayers.length < MIN_REMATCH_PLAYERS) {
               ws.send(JSON.stringify({ type: WS_EVENTS.ERROR, payload: { message: "Not enough of your original group is still here to rematch." } }));
               return;
             }

             // Bug fix: this used to hardcode winners = ['civilian', 'doctor',
             // 'detective'] whenever mafia lost, so bodyguard, vigilante, and
             // mayor players never got their win credited on a rematch even
             // when their side won. It also had no way to credit a jester
             // win at all — re-deriving "who won" from `survivors` can't
             // work for the jester, since winning IS being voted out (dead,
             // not a survivor) — the exact scenario this recompute treats as
             // a loss for everyone.
             //
             // finalizeGameEnd already recorded the real winner
             // ('civilians' | 'mafia' | 'jester') in gameHistory when the
             // game actually ended, using the same per-player isWinner
             // logic below — read that back instead of guessing from
             // current player state, which is stale/insufficient for
             // exactly the case that mattered.
             const roomHistory = gameHistory.get(myRoomId) || [];
             const gameEndEntry = [...roomHistory].reverse().find((h: any) => h.type === 'game_end');
             const recordedWinner: 'civilians' | 'mafia' | 'jester' | null = gameEndEntry?.winner ?? null;

             let winners: string[] | null = null;
             if (!recordedWinner) {
               // Defensive fallback only — every game-ending path calls
               // finalizeGameEnd, so this shouldn't normally trigger, but
               // if gameHistory was ever cleared/missing, fall back to the
               // old best-effort computation rather than crediting no one.
               const survivors = players.filter((p: Player) => p.isAlive);
               const mafiaCount = survivors.filter(p => p.role === 'mafia').length;
               if (mafiaCount > 0 && survivors.length - mafiaCount === 0) winners = ['mafia'];
               else if (mafiaCount === 0) {
                 winners = Array.from(new Set(players.map((p: Player) => p.role).filter((r): r is string => !!r && r !== 'mafia' && r !== 'jester')));
               } else {
                 winners = [];
               }
             }

             for (const p of players) {
               if (p.isBot) {
                 await storage.updatePlayer(p.id, { role: null, isAlive: true, isSpectator: false, gameHistory: [] });
                 continue;
               }
               const isWinner = recordedWinner
                 ? (recordedWinner === 'jester' ? p.role === 'jester' :
                    recordedWinner === 'civilians' ? p.role !== 'mafia' :
                    recordedWinner === 'mafia' ? p.role === 'mafia' : false)
                 : !!(p.role && winners?.includes(p.role));
               const newWins = (p.wins || 0) + (isWinner ? 1 : 0);
               const newGamesPlayed = (p.gamesPlayed || 0) + 1;
               
               const currentAchievements = (p.achievements as string[]) || [];
               const earnedAchievements = new Set(currentAchievements);
               
               if (isWinner && !earnedAchievements.has('first_win')) earnedAchievements.add('first_win');
               if (isWinner && p.role === 'mafia' && newWins >= 5) earnedAchievements.add('mafia_master');
               const alivePlayers = players.filter(pl => pl.isAlive);
               if (isWinner && p.role !== 'mafia' && alivePlayers.length === 1 && alivePlayers[0].id === p.id) earnedAchievements.add('survivor');
               if (isWinner && ((room.settings as any).phaseDuration <= 15)) earnedAchievements.add('quick_thinker');

               await storage.updatePlayer(p.id, { 
                 role: null, isAlive: true, isSpectator: false, 
                 gamesPlayed: newGamesPlayed, wins: newWins,
                 achievements: Array.from(earnedAchievements), gameHistory: []
               });
             }
             
             gameActions.delete(myRoomId);
             gameHistory.delete(myRoomId);
             crowdFavoriteVotes.delete(myRoomId);
             messageReactionsByRoom.delete(myRoomId);
             if (phaseTimers.has(myRoomId)) { clearTimeout(phaseTimers.get(myRoomId)); phaseTimers.delete(myRoomId); }
             await storage.deleteMessagesByRoom(myRoomId);
             await storage.updateRoom(myRoomId, { status: 'lobby', phase: 'lobby', turn: 1 });
             broadcastState(myRoomId);
             return;
           }

           if (action.type === 'tutorial_ready') {
             const gate = turnOneReadyGates.get(myRoomId);
             if (gate) {
               gate.pending.delete(me.id);
               if (gate.pending.size === 0) gate.resolve();
             }
             return;
           }

           if (action.type === 'vote') {
             console.log("VOTE RECEIVED:", { status: room.status, phase: room.phase, targetId: action.targetId, meId: me.id, meAlive: me.isAlive });
             if (room.status !== 'day' || room.phase !== 'voting') {
               console.log("VOTE REJECTED - Wrong phase. Expected: day/voting, Got:", room.status, room.phase);
               return;
             }
             const target = players.find((p: Player) => p.id === action.targetId);
             if (me.isAlive && target?.isAlive) {
               actions.votes.set(me.id, action.targetId);
               gameActions.set(myRoomId, actions);
               bumpActivity(myRoomId, me.id, "votes");
               broadcastState(myRoomId);
               const voteLang = normalizeLang((room.settings as any)?.language);
               ws.send(JSON.stringify({ type: 'notification', payload: { title: sysMsg("voteRegisteredTitle", voteLang), body: sysMsg("voteRegisteredBody", voteLang) } }));

               // Bug fix: bots used to vote the instant ANY real player voted
               // — not the LAST one — and with zero delay, which also meant
               // the phase could end the moment the first of several real
               // voters weighed in, cutting off anyone slower. Bots now wait
               // until every real (non-bot) alive player has voted, then
               // vote 2 seconds later — a real, consistent pause, not
               // instant and not a long random wait.
               const allAlivePlayers = players.filter((p: Player) => p.isAlive);
               const realAlivePlayers = allAlivePlayers.filter((p: Player) => !p.isBot);
               const allRealVoted = realAlivePlayers.every((p: Player) => actions.votes.has(p.id));
               if (allRealVoted) {
                 if (realAlivePlayers.length === allAlivePlayers.length) {
                   // No bots left alive to wait on — every vote that could
                   // possibly come in already has. Advance right away.
                   console.log("ALL PLAYERS VOTED - Advancing immediately");
                   if (phaseTimers.has(myRoomId)) {
                     clearTimeout(phaseTimers.get(myRoomId));
                     phaseTimers.delete(myRoomId);
                   }
                   await advancePhase(myRoomId, wss, storage, roomClients, clients, gameActions);
                 } else if (actions.fastVoteScheduledTurn !== room.turn) {
                   // Bug fix: this used to be a plain boolean that, once set
                   // true in turn 1's vote, stayed true forever — the shared
                   // `actions` object survives the whole game; only its
                   // .votes Map gets cleared between rounds (see
                   // actions.votes.clear() elsewhere), not the object
                   // itself. That silently disabled this fast-vote path for
                   // every voting round after the first. Keyed by turn
                   // number instead, so each round gets its own check.
                   actions.fastVoteScheduledTurn = room.turn;
                   gameActions.set(myRoomId, actions);
                   void scheduleFastVoteResolution(myRoomId, wss, storage, roomClients, clients, gameActions);
                 }
               }
             }
             return;
           }

           // Feature: skip discussion early. Any alive player can vote to
           // skip straight to voting; once more than half of alive players
           // have, the discussion phase ends immediately instead of running
           // its full configured length.
           if (action.type === 'skip_discussion') {
             if (room.status !== 'day' || room.phase !== 'discussion') return;
             if (!me.isAlive) return;
             actions.skipDiscussion = actions.skipDiscussion || new Set<string>();
             actions.skipDiscussion.add(me.id);
             // Bots follow a human's skip: once a real player votes to skip,
             // every living bot votes to skip too (they never vote on their
             // own, so without this a lone human could never reach a majority
             // in a mostly-bot room).
             if (!me.isBot) {
               for (const bot of players) {
                 if (bot.isBot && bot.isAlive) actions.skipDiscussion.add(bot.id);
               }
             }
             gameActions.set(myRoomId, actions);
             broadcastState(myRoomId);

             const alivePlayers = players.filter((p: Player) => p.isAlive);
             // Only count votes from players who are still alive (a player
             // who voted and then died shouldn't count toward the majority).
             const skipCount = alivePlayers.filter((p: Player) => actions.skipDiscussion.has(p.id)).length;
             // Strict majority: 3 of 6 is not enough, 4 of 7 is.
             if (alivePlayers.length > 0 && skipCount > alivePlayers.length / 2) {
               if (phaseTimers.has(myRoomId)) {
                 clearTimeout(phaseTimers.get(myRoomId));
                 phaseTimers.delete(myRoomId);
               }
               await advancePhase(myRoomId, wss, storage, roomClients, clients, gameActions);
             }
             return;
           }

           if (room.phase === 'mafia' && me.role === 'mafia' && action.type === 'kill') {
             console.log(`[Room ${myRoomId}] MAFIA KILL #1: ${me.name} targeting ${action.targetId}`);
             const target = players.find((p: Player) => p.id === action.targetId);
             if (target?.isAlive && target.role !== 'mafia') {
               actions.mafiaKills.set(me.id, action.targetId);
               gameActions.set(myRoomId, actions);

               const mafiaBots = players.filter((p: Player) => p.isBot && p.isAlive && p.role === 'mafia' && !actions.mafiaKills.has(p.id));
               const chatHint = mafiaChatHints.get(myRoomId);
               for (const bot of mafiaBots) {
                 const nonMafiaAlive = players.filter((p: Player) => p.isAlive && p.role !== 'mafia');
                 if (nonMafiaAlive.length > 0) {
                   if (chatHint?.commandTarget && nonMafiaAlive.some((p: Player) => p.id === chatHint.commandTarget)) {
                     actions.mafiaKills.set(bot.id, chatHint.commandTarget);
                   } else {
                     const avoiding = chatHint?.avoidTargets && chatHint.avoidTargets.size > 0
                       ? nonMafiaAlive.filter((p: Player) => !chatHint.avoidTargets!.has(p.id))
                       : nonMafiaAlive;
                     const pool = avoiding.length > 0 ? avoiding : nonMafiaAlive;
                     actions.mafiaKills.set(bot.id, pool[Math.floor(Math.random() * pool.length)].id);
                   }
                 }
               }
               gameActions.set(myRoomId, actions);

               broadcastState(myRoomId);
               const killLang = normalizeLang((room.settings as any)?.language);
               ws.send(JSON.stringify({ type: 'notification', payload: { title: sysMsg("targetLockedTitle", killLang), body: sysMsg("targetLockedBody", killLang, { name: target.name }) } }));
               
               if (haveAllRoleHoldersActed(players, 'mafia', actions.mafiaKills)) {
                 if (phaseTimers.has(myRoomId)) { 
                   clearTimeout(phaseTimers.get(myRoomId)); 
                   phaseTimers.delete(myRoomId); 
                 }
                 await advancePhase(myRoomId, wss, storage, roomClients, clients, gameActions);
               }
             }
             return;
           }

           if (room.phase === 'doctor' && me.role === 'doctor' && action.type === 'heal') {
             const target = players.find((p: Player) => p.id === action.targetId);
             const healLang = normalizeLang((room.settings as any)?.language);
             if (target?.isAlive && mayorRevealed.get(myRoomId)?.has(target.id)) {
               ws.send(JSON.stringify({ type: WS_EVENTS.ERROR, payload: { message: sysMsg("cannotTargetRevealedMayor", healLang) } }));
               return;
             }
             if (target?.isAlive) {
               actions.doctorSaves.set(me.id, action.targetId);
               gameActions.set(myRoomId, actions);

               const doctorBots = players.filter((p: Player) => p.isBot && p.isAlive && p.role === 'doctor' && p.id !== me.id && !actions.doctorSaves.has(p.id));
               for (const bot of doctorBots) {
                 const eligible = players.filter((p: Player) => p.isAlive && p.id !== bot.id);
                 if (eligible.length > 0) {
                   actions.doctorSaves.set(bot.id, eligible[Math.floor(Math.random() * eligible.length)].id);
                 }
               }
               gameActions.set(myRoomId, actions);

               broadcastState(myRoomId);
               ws.send(JSON.stringify({ type: 'notification', payload: { title: sysMsg("protectionAppliedTitle", healLang), body: sysMsg("protectionAppliedBody", healLang, { name: target.name }) } }));
               
               if (haveAllRoleHoldersActed(players, 'doctor', actions.doctorSaves)) {
                 if (phaseTimers.has(myRoomId)) { 
                   clearTimeout(phaseTimers.get(myRoomId)); 
                   phaseTimers.delete(myRoomId); 
                 }
                 await advancePhase(myRoomId, wss, storage, roomClients, clients, gameActions);
               }
             }
             return;
           }

           if (room.phase === 'detective' && me.role === 'detective' && action.type === 'check') {
             const target = players.find((p: Player) => p.id === action.targetId);
             if (target) {
                actions.detectiveChecks.set(me.id, target.id);
                gameActions.set(myRoomId, actions);

                const detectiveBots = players.filter((p: Player) => p.isBot && p.isAlive && p.role === 'detective' && p.id !== me.id && !actions.detectiveChecks.has(p.id));
                for (const bot of detectiveBots) {
                  const eligible = players.filter((p: Player) => p.isAlive && p.id !== bot.id);
                  if (eligible.length > 0) {
                    actions.detectiveChecks.set(bot.id, eligible[Math.floor(Math.random() * eligible.length)].id);
                  }
                }
                gameActions.set(myRoomId, actions);

                const isMafia = target.role === 'mafia';
                ws.send(JSON.stringify({ type: 'check_result', payload: { isMafia, targetId: target.id } }));
                if (isMafia) {
                  await storage.updateRoom(myRoomId, { status: 'ended' });
                  const detectiveLang = normalizeLang((room.settings as any)?.language);
                  await storage.createMessage({ roomId: myRoomId, playerId: 0, playerName: sysName(detectiveLang), content: sysMsg("detectiveDiscoveredMafia", detectiveLang, { name: target.name }), isSpectator: false });
                  const instantWinHistory = gameHistory.get(myRoomId) || [];
                  instantWinHistory.push({ type: 'night', turn: room.turn, events: [{ type: 'detective_check', target: target.name, isMafia: true, detectiveId: me.id }] });
                  gameHistory.set(myRoomId, instantWinHistory);
                  await finalizeGameEnd(myRoomId, storage, 'civilians', gameActions);
                  broadcastState(myRoomId);
                } else {
                  if (haveAllRoleHoldersActed(players, 'detective', actions.detectiveChecks)) {
                    if (phaseTimers.has(myRoomId)) { 
                      clearTimeout(phaseTimers.get(myRoomId)); 
                      phaseTimers.delete(myRoomId); 
                    }
                    await advancePhase(myRoomId, wss, storage, roomClients, clients, gameActions);
                  }
                }
             }
             return;
           }

           if (room.phase === 'bodyguard' && me.role === 'bodyguard' && (action as any).type === 'bodyguard_protect') {
             const target = players.find((p: Player) => p.id === (action as any).targetId);
             const bgLang = normalizeLang((room.settings as any)?.language);
             if (target?.id === me.id) return; // can't protect self
             if (target?.isAlive && mayorRevealed.get(myRoomId)?.has(target.id)) {
               ws.send(JSON.stringify({ type: WS_EVENTS.ERROR, payload: { message: sysMsg("cannotTargetRevealedMayor", bgLang) } }));
               return;
             }
             if (target?.isAlive) {
               actions.guards.set(me.id, target.id);
               gameActions.set(myRoomId, actions);

               const bodyguardBots = players.filter((p: Player) => p.isBot && p.isAlive && p.role === 'bodyguard' && p.id !== me.id && !actions.guards.has(p.id));
               for (const bot of bodyguardBots) {
                 const eligible = players.filter((p: Player) => p.isAlive && p.id !== bot.id);
                 if (eligible.length > 0) {
                   actions.guards.set(bot.id, eligible[Math.floor(Math.random() * eligible.length)].id);
                 }
               }
               gameActions.set(myRoomId, actions);

               broadcastState(myRoomId);
               ws.send(JSON.stringify({ type: 'notification', payload: { title: sysMsg("protectionAppliedTitle", bgLang), body: sysMsg("protectionAppliedBody", bgLang, { name: target.name }) } }));
               if (haveAllRoleHoldersActed(players, 'bodyguard', actions.guards)) {
                 if (phaseTimers.has(myRoomId)) {
                   clearTimeout(phaseTimers.get(myRoomId));
                   phaseTimers.delete(myRoomId);
                 }
                 await advancePhase(myRoomId, wss, storage, roomClients, clients, gameActions);
               }
             }
             return;
           }

           if (room.phase === 'vigilante' && me.role === 'vigilante' && (action as any).type === 'vigilante_shoot') {
             const target = players.find((p: Player) => p.id === (action as any).targetId);
             const vigiLang = normalizeLang((room.settings as any)?.language);
             const bullets = vigilanteBullets.get(myRoomId)?.get(me.id) ?? 0;
             if (bullets <= 0) {
               ws.send(JSON.stringify({ type: WS_EVENTS.ERROR, payload: { message: sysMsg("noBulletsLeft", vigiLang) } }));
               return;
             }
             if (target?.isAlive && target.id !== me.id) {
               actions.shots.set(me.id, target.id);
               gameActions.set(myRoomId, actions);
               const bulletsMap = vigilanteBullets.get(myRoomId) || new Map<number, number>();
               bulletsMap.set(me.id, bullets - 1);
               vigilanteBullets.set(myRoomId, bulletsMap);

               const vigilanteBots = players.filter((p: Player) => p.isBot && p.isAlive && p.role === 'vigilante' && p.id !== me.id && !actions.shots.has(p.id));
               for (const bot of vigilanteBots) {
                 const botBulletsLeft = bulletsMap.get(bot.id) ?? 2;
                 if (botBulletsLeft > 0 && Math.random() > 0.65) {
                   const eligible = players.filter((p: Player) => p.isAlive && p.id !== bot.id);
                   if (eligible.length > 0) {
                     actions.shots.set(bot.id, eligible[Math.floor(Math.random() * eligible.length)].id);
                     bulletsMap.set(bot.id, botBulletsLeft - 1);
                   }
                 }
               }
               vigilanteBullets.set(myRoomId, bulletsMap);
               gameActions.set(myRoomId, actions);

               broadcastState(myRoomId);
               ws.send(JSON.stringify({ type: 'notification', payload: { title: sysMsg("targetLockedTitle", vigiLang), body: sysMsg("targetLockedBody", vigiLang, { name: target.name }) } }));
               if (haveAllRoleHoldersActed(players, 'vigilante', actions.shots)) {
                 if (phaseTimers.has(myRoomId)) {
                   clearTimeout(phaseTimers.get(myRoomId));
                   phaseTimers.delete(myRoomId);
                 }
                 await advancePhase(myRoomId, wss, storage, roomClients, clients, gameActions);
               }
             }
             return;
           }

           // Mayor can reveal once, any time during the day, to double their vote
           // weight — at the cost of becoming unhealable/unguardable from then on.
           if (me.role === 'mayor' && (action as any).type === 'mayor_reveal') {
             if (room.status !== 'day' || !me.isAlive) return;
             if (!mayorRevealed.has(myRoomId)) mayorRevealed.set(myRoomId, new Set());
             const revealedSet = mayorRevealed.get(myRoomId)!;
             if (revealedSet.has(me.id)) return; // already revealed
             revealedSet.add(me.id);
             const mayorLang = normalizeLang((room.settings as any)?.language);
             await storage.createMessage({ roomId: myRoomId, playerId: 0, playerName: sysName(mayorLang), content: sysMsg("mayorRevealedBody", mayorLang, { name: me.name }) });
             broadcastState(myRoomId);
             return;
           }

           // Referral fraud prevention: other players can flag someone as AFK.
           // 2+ distinct reporters in one game counts as a confirmed incident
           // against that account (see finalizeGameEnd), which blocks any
           // pending referral payout tied to it.
           if (action.type === 'crowd_favorite_vote') {
             // Ghosts only — the whole point is it's a spectator's pick with
             // zero effect on the actual game, so it doesn't touch `actions`
             // (the real vote/kill/heal/etc. tallies) at all.
             const target = players.find((p: Player) => p.id === (action as any).targetId);
             // Crowd Favorite is only part of the seeded bot showcase rooms —
             // never real games (Quick Match / Join a Game rooms).
             if ((room.settings as any)?.seeded === true && myRoomId && me && !me.isAlive && room.status !== 'lobby' && room.status !== 'ended' && target && target.id !== me.id) {
               if (!crowdFavoriteVotes.has(myRoomId)) crowdFavoriteVotes.set(myRoomId, new Map());
               crowdFavoriteVotes.get(myRoomId)!.set(me.id, target.id);
               broadcastState(myRoomId);
             }
             return;
           }

           if (action.type === 'end_screen_reaction') {
             // Only makes sense once a game has actually ended, and the
             // emoji is checked against the same fixed whitelist the client
             // buttons are built from — never trust the client not to send
             // something else here.
             const emoji = (action as any).emoji;
             if (myRoomId && me && room.status === 'ended' && END_SCREEN_REACTIONS.includes(emoji)) {
               broadcastReaction(myRoomId, { id: `${me.id}-${Date.now()}`, emoji, playerName: me.name });
             }
             return;
           }

           if (action.type === 'toggle_message_reaction') {
             // Synced chat message reactions — toggles the current player's
             // id in/out of the reactor list for this message+emote and
             // resyncs the whole room via the normal state broadcast, same
             // as every other room-state-changing action. Emote isn't
             // restricted to a fixed whitelist (unlike end-screen reactions
             // above) since this reuses the client's existing free-form
             // REACTION_EMOTES set — cap the length defensively anyway
             // since it's still client-supplied input.
             const { messageId, emote } = action as any;
             if (myRoomId && me && typeof messageId === 'number' && typeof emote === 'string' && emote.length > 0 && emote.length <= 8) {
               if (!messageReactionsByRoom.has(myRoomId)) messageReactionsByRoom.set(myRoomId, {});
               const roomReactions = messageReactionsByRoom.get(myRoomId)!;
               if (!roomReactions[messageId]) roomReactions[messageId] = {};
               if (!roomReactions[messageId][emote]) roomReactions[messageId][emote] = [];
               const reactors = roomReactions[messageId][emote];
               const idx = reactors.indexOf(me.id);
               if (idx >= 0) {
                 reactors.splice(idx, 1);
                 if (reactors.length === 0) delete roomReactions[messageId][emote];
                 if (Object.keys(roomReactions[messageId]).length === 0) delete roomReactions[messageId];
               } else {
                 reactors.push(me.id);
               }
               await broadcastState(myRoomId);
             }
             return;
           }

           if (action.type === 'report_afk') {
             const target = players.find((p: Player) => p.id === (action as any).targetId);
             if (myRoomId && me?.isAlive && target && target.id !== me.id) {
               if (!afkReports.has(myRoomId)) afkReports.set(myRoomId, new Map());
               const roomReports = afkReports.get(myRoomId)!;
               if (!roomReports.has(target.id)) roomReports.set(target.id, new Set());
               roomReports.get(target.id)!.add(me.id);
             }
             return;
           }

           if (action.type === 'unreport_afk') {
             const target = players.find((p: Player) => p.id === (action as any).targetId);
             if (myRoomId && target) {
               afkReports.get(myRoomId)?.get(target.id)?.delete(me.id);
             }
             return;
           }
           
           if (action.type === 'skip' && me.isHost) {
              advancePhase(myRoomId, wss, storage, roomClients, clients, gameActions);
           }
           
           gameActions.set(myRoomId, actions);
           broadcastState(myRoomId);
        }
      } catch (e) {
        console.error("WS Message Error", e);
      }
    });

    ws.on('close', () => {
      if (mySessionId && myRoomId) {
        roomClients.get(myRoomId)?.delete(mySessionId);
        clients.delete(mySessionId);

        const roomIdAtClose = myRoomId;
        const sessionIdAtClose = mySessionId;
        // Feature: Pre-game ready-up lobby — a disconnect during the lobby
        // phase always clears that player's ready state and cancels any
        // running grace-period countdown. They resync as "not ready" on
        // reconnect (use-game.ts just re-fetches state, which reflects this),
        // so a drop can never silently sail the room through to bot-fill.
        (async () => {
          try {
            const room = await storage.getRoom(roomIdAtClose);
            if (room?.status !== 'lobby') return;
            const players = await storage.getPlayersInRoom(roomIdAtClose);
            const player = players.find((p: Player) => p.sessionId === sessionIdAtClose);
            if (player && !player.isBot && player.isReady) {
              await storage.updatePlayer(player.id, { isReady: false });
            }
            clearReadyTimer(roomIdAtClose);
            broadcastState(roomIdAtClose);
          } catch (err) {
            console.error("Error resetting ready state on disconnect:", err);
          }
        })();
      }
    });
  });

  // Leaderboard
  // Feature: Friends list + private lobbies. All identified via the
  // verified bearer token — never a client-supplied supabaseUserId — same
  // pattern as room creation's verifiedSupabaseUserId above (see the
  // Security fix #4 comment there for why).
  // Feature: syncs a `users` row from the verified Supabase session.
  // Real accounts previously existed only in Supabase auth — nothing ever
  // wrote a matching row into this app's own `users` table, so friend
  // requests (which look someone up by username in that table) could never
  // find a real account. Called from AuthCallback.tsx and Login.tsx right
  // after a session exists; safe to call repeatedly (idempotent upsert).
  app.post("/api/auth/sync-profile", async (req, res) => {
    try {
      const supabaseUserId = await getVerifiedSupabaseUserId(req);
      if (!supabaseUserId) return res.status(401).json({ message: "Not authenticated" });
      if (!supabaseAdmin) return res.status(500).json({ message: "Auth not configured" });

      const authHeader = req.headers?.authorization || "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
      const { data } = await supabaseAdmin.auth.getUser(token);
      const displayName =
        (data?.user?.user_metadata as any)?.display_name ||
        (typeof req.body?.displayName === "string" ? req.body.displayName : "") ||
        "Player";
      const email = data?.user?.email ?? null;

      const user = await storage.upsertUserFromAuth(supabaseUserId, displayName, email);
      res.json({ id: user.id, username: user.username, name: user.name });
    } catch (e) {
      console.error("POST /api/auth/sync-profile error:", e);
      res.status(500).json({ message: "Failed to sync profile." });
    }
  });

  // Feature: Friends online status. A friend is considered online if their
  // last heartbeat (see POST /api/presence/ping below) landed within this
  // window. 45s gives a comfortable margin around the 20s ping interval the
  // client uses, so one missed/delayed ping doesn't flicker someone offline.
  const ONLINE_WINDOW_MS = 45_000;

  app.get("/api/friends", async (req, res) => {
    try {
      // Security fix (#4, extended): read-only, but still a good idea to
      // require the same 2FA proof as the write friend routes now that
      // authFetch.ts attaches it automatically for every caller — no
      // extra client work needed here since Friends.tsx already goes
      // through authFetchJson.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;

      const rows = await storage.getFriendshipsForUser(myId);
      const otherIds = Array.from(new Set(rows.map(r => r.requesterId === myId ? r.addresseeId : r.requesterId)));
      const users = await Promise.all(otherIds.map(id => storage.getUserBySupabaseId(id)));
      const userById = new Map(otherIds.map((id, i) => [id, users[i]]));

      const friends: any[] = [];
      const incoming: any[] = [];
      const outgoing: any[] = [];
      for (const r of rows) {
        const otherId = r.requesterId === myId ? r.addresseeId : r.requesterId;
        const u = userById.get(otherId);
        const lastSeenAt = u?.lastSeenAt ? new Date(u.lastSeenAt as any).getTime() : 0;
        const isOnline = Date.now() - lastSeenAt < ONLINE_WINDOW_MS;
        const entry = { friendshipId: r.id, supabaseUserId: otherId, name: u?.name || "Unknown", avatar: u?.avatar || "👤", isOnline };
        if (r.status === "accepted") friends.push(entry);
        else if (r.requesterId === myId) outgoing.push(entry);
        else incoming.push(entry);
      }
      res.json({ friends, incoming, outgoing });
    } catch (e) {
      console.error("GET /api/friends error:", e);
      res.status(500).json({ message: "Failed to load friends." });
    }
  });

  // Feature: Friends online status. The client calls this every ~20s while
  // the app is open (see Friends.tsx) — just stamps "active right now."
  // Deliberately dumb and cheap: no WebSocket, no disconnect-tracking, so it
  // can't produce "ghost" online users the way an unreliable disconnect
  // event can. If the pings stop for any reason, the person just ages out
  // of the ONLINE_WINDOW_MS above on their own.
  app.post("/api/presence/ping", async (req, res) => {
    try {
      // Security fix (#4, extended): low-stakes (just a timestamp touch),
      // but consistent with the rest of this pass — free to upgrade since
      // App.tsx already calls this via authFetch, which now attaches
      // x-mfa-token automatically.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;
      await storage.touchUserPresence(myId);
      res.json({ ok: true });
    } catch (e) {
      console.error("POST /api/presence/ping error:", e);
      res.status(500).json({ message: "Failed to record presence." });
    }
  });

  app.post("/api/friends/request", async (req, res) => {
    try {
      // Security fix (#4, extended): friend requests link accounts
      // together and feed private-lobby invites — was using
      // getVerifiedSupabaseUserId, which only proves the password was
      // right, not that this app's own 2FA step was completed. Paired
      // with authFetch.ts now attaching x-mfa-token to every call
      // (Friends.tsx uses authFetch/authFetchJson exclusively, so no
      // client-side change was needed there beyond that).
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;
      const { username } = req.body || {};
      if (!username || typeof username !== "string") return res.status(400).json({ message: "Username required." });

      const target = await storage.getUserByUsername(username);
      if (!target || !target.supabaseUserId) return res.status(404).json({ message: "No account found with that username." });
      if (target.supabaseUserId === myId) return res.status(400).json({ message: "You can't friend yourself." });

      const existing = await storage.getFriendshipBetween(myId, target.supabaseUserId);
      if (existing) return res.status(400).json({ message: existing.status === "accepted" ? "Already friends." : "A request already exists between you two." });

      const friendship = await storage.createFriendRequest(myId, target.supabaseUserId);
      // createFriendRequest returns the pre-existing row (not a new one)
      // when it catches the DB-level race — friendship.id existing already
      // isn't itself distinguishable here, but returning 201 either way is
      // fine: the end state (a pending/accepted request exists) is correct
      // regardless of which of the two racing requests "won."
      res.status(201).json({ friendshipId: friendship.id });
    } catch (e) {
      console.error("POST /api/friends/request error:", e);
      res.status(500).json({ message: "Failed to send friend request." });
    }
  });

  app.post("/api/friends/respond", async (req, res) => {
    try {
      // Security fix (#4, extended): see /api/friends/request above.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;
      const { friendshipId, accept } = req.body || {};
      if (!friendshipId) return res.status(400).json({ message: "friendshipId required." });

      const rows = await storage.getFriendshipsForUser(myId);
      const friendship = rows.find(r => r.id === Number(friendshipId));
      // Only the addressee can accept/decline — the requester waiting on
      // their own outgoing request has nothing valid to respond to here.
      if (!friendship || friendship.addresseeId !== myId) return res.status(404).json({ message: "Request not found." });

      if (accept) {
        await storage.updateFriendshipStatus(friendship.id, "accepted");
      } else {
        await storage.deleteFriendship(friendship.id);
      }
      res.json({ ok: true });
    } catch (e) {
      console.error("POST /api/friends/respond error:", e);
      res.status(500).json({ message: "Failed to respond to friend request." });
    }
  });

  app.post("/api/friends/remove", async (req, res) => {
    try {
      // Security fix (#4, extended): see /api/friends/request above.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;
      const { friendshipId } = req.body || {};
      const rows = await storage.getFriendshipsForUser(myId);
      const friendship = rows.find(r => r.id === Number(friendshipId));
      if (!friendship) return res.status(404).json({ message: "Not found." });
      await storage.deleteFriendship(friendship.id);
      res.json({ ok: true });
    } catch (e) {
      console.error("POST /api/friends/remove error:", e);
      res.status(500).json({ message: "Failed to remove friend." });
    }
  });

  // Feature: Private lobbies. Host invites a friend to a specific room —
  // recorded on the room's own settings (invitedSupabaseUserIds) rather
  // than a separate notifications table, since there's no push-delivery
  // system in this app; the invited friend discovers it by checking
  // GET /api/friends/invites, which their client can poll.
  app.post("/api/rooms/:code/invite", async (req, res) => {
    try {
      // Security fix (#4, extended): see /api/friends/request above.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;
      const { friendSupabaseUserId } = req.body || {};
      if (!friendSupabaseUserId) return res.status(400).json({ message: "friendSupabaseUserId required." });

      const room = await storage.getRoomByCode(req.params.code);
      if (!room) return res.status(404).json({ message: "Room not found." });

      const roomPlayers = await storage.getPlayersInRoom(room.id);
      const host = roomPlayers.find(p => p.isHost);
      if (!host || host.supabaseUserId !== myId) return res.status(403).json({ message: "Only the host can invite." });

      // Must actually be friends — invites aren't a way to message a
      // stranger a room code.
      const friendship = await storage.getFriendshipBetween(myId, friendSupabaseUserId);
      if (!friendship || friendship.status !== "accepted") return res.status(403).json({ message: "You can only invite friends." });

      const currentSettings = room.settings as any;
      const invited: string[] = Array.isArray(currentSettings.invitedSupabaseUserIds) ? currentSettings.invitedSupabaseUserIds : [];
      if (!invited.includes(friendSupabaseUserId)) invited.push(friendSupabaseUserId);
      await storage.updateRoom(room.id, { settings: { ...currentSettings, invitedSupabaseUserIds: invited } });
      res.json({ ok: true });
    } catch (e) {
      console.error("POST /api/rooms/:code/invite error:", e);
      res.status(500).json({ message: "Failed to send invite." });
    }
  });

  app.get("/api/friends/invites", async (req, res) => {
    try {
      // Security fix (#4, extended): see /api/friends above.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;

      // No index on settings->invitedSupabaseUserIds, so this is a scan —
      // fine at this app's scale (matches the existing lobby-only, small
      // active-room-count assumption elsewhere), but would need a real
      // notifications table if room volume ever grows a lot.
      const openRooms = await storage.getOpenPrivateRoomsInvitingUser(myId);
      res.json({
        invites: openRooms.map(r => ({ code: r.code, roomName: (r.settings as any)?.roomName || null })),
      });
    } catch (e) {
      console.error("GET /api/friends/invites error:", e);
      res.status(500).json({ message: "Failed to load invites." });
    }
  });

  // Feature: Crews (team system). Design choices — see the comment above
  // the `crews`/`crewMembers` tables in schema.ts for the full reasoning:
  // one accepted crew per user at a time, any member can invite by
  // username (no pre-existing friendship required, same as a friend
  // request itself), only the founder can remove members or disband.
  app.get("/api/crews", async (req, res) => {
    try {
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;

      const myMembership = await storage.getAcceptedCrewMembership(myId);
      if (!myMembership) return res.json({ crew: null, members: [], isFounder: false });

      const crew = await storage.getCrewById(myMembership.crewId);
      if (!crew) return res.json({ crew: null, members: [], isFounder: false });

      const memberRows = await storage.getCrewMembersForCrew(crew.id);
      const users = await Promise.all(memberRows.map(m => storage.getUserBySupabaseId(m.supabaseUserId)));
      const userById = new Map(memberRows.map((m, i) => [m.supabaseUserId, users[i]]));

      const members = memberRows.map(m => {
        const u = userById.get(m.supabaseUserId);
        const lastSeenAt = u?.lastSeenAt ? new Date(u.lastSeenAt as any).getTime() : 0;
        const isOnline = Date.now() - lastSeenAt < ONLINE_WINDOW_MS;
        return { crewMemberId: m.id, supabaseUserId: m.supabaseUserId, name: u?.name || "Unknown", avatar: u?.avatar || "👤", role: m.role, isOnline };
      });

      res.json({ crew: { id: crew.id, name: crew.name, founderId: crew.founderId }, members, isFounder: myMembership.role === "founder" });
    } catch (e) {
      console.error("GET /api/crews error:", e);
      res.status(500).json({ message: "Failed to load crew." });
    }
  });

  app.get("/api/crews/invites", async (req, res) => {
    try {
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;

      const rows = await storage.getPendingCrewInvitesForUser(myId);
      const crewsById = new Map<number, any>();
      for (const r of rows) {
        if (!crewsById.has(r.crewId)) crewsById.set(r.crewId, await storage.getCrewById(r.crewId));
      }
      res.json({
        invites: rows.map(r => ({ crewMemberId: r.id, crewId: r.crewId, crewName: crewsById.get(r.crewId)?.name || "Unknown Crew" })),
      });
    } catch (e) {
      console.error("GET /api/crews/invites error:", e);
      res.status(500).json({ message: "Failed to load crew invites." });
    }
  });

  app.post("/api/crews", async (req, res) => {
    try {
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;
      const { name } = req.body || {};
      if (!name || typeof name !== "string" || !name.trim()) return res.status(400).json({ message: "Crew name required." });
      if (name.trim().length > 30) return res.status(400).json({ message: "Crew name must be 30 characters or fewer." });

      const existing = await storage.getAcceptedCrewMembership(myId);
      if (existing) return res.status(400).json({ message: "Leave your current crew before creating a new one." });

      const crew = await storage.createCrew(name.trim(), myId);
      res.status(201).json({ crewId: crew.id });
    } catch (e) {
      console.error("POST /api/crews error:", e);
      res.status(500).json({ message: "Failed to create crew." });
    }
  });

  app.post("/api/crews/invite", async (req, res) => {
    try {
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;
      const { username } = req.body || {};
      if (!username || typeof username !== "string") return res.status(400).json({ message: "Username required." });

      const myMembership = await storage.getAcceptedCrewMembership(myId);
      if (!myMembership) return res.status(403).json({ message: "You're not in a crew." });

      const target = await storage.getUserByUsername(username);
      if (!target || !target.supabaseUserId) return res.status(404).json({ message: "No account found with that username." });
      if (target.supabaseUserId === myId) return res.status(400).json({ message: "You can't invite yourself." });

      const targetAccepted = await storage.getAcceptedCrewMembership(target.supabaseUserId);
      if (targetAccepted) return res.status(400).json({ message: "That player is already in a crew." });

      const existingInvite = await storage.getCrewMembershipForPair(myMembership.crewId, target.supabaseUserId);
      if (existingInvite) return res.status(400).json({ message: "An invite already exists for that player." });

      const member = await storage.createCrewInvite(myMembership.crewId, target.supabaseUserId, myId);
      res.status(201).json({ crewMemberId: member.id });
    } catch (e) {
      console.error("POST /api/crews/invite error:", e);
      res.status(500).json({ message: "Failed to send crew invite." });
    }
  });

  app.post("/api/crews/respond", async (req, res) => {
    try {
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;
      const { crewMemberId, accept } = req.body || {};
      if (!crewMemberId) return res.status(400).json({ message: "crewMemberId required." });

      const invite = await storage.getCrewMemberById(Number(crewMemberId));
      if (!invite || invite.supabaseUserId !== myId || invite.status !== "pending") {
        return res.status(404).json({ message: "Invite not found." });
      }

      if (accept) {
        // Re-check at accept time, not just at invite time — the person
        // may have joined a different crew in the meantime.
        const alreadyInACrew = await storage.getAcceptedCrewMembership(myId);
        if (alreadyInACrew) return res.status(400).json({ message: "You're already in a crew." });
        await storage.updateCrewMemberStatus(invite.id, "accepted");
      } else {
        await storage.deleteCrewMember(invite.id);
      }
      res.json({ ok: true });
    } catch (e) {
      console.error("POST /api/crews/respond error:", e);
      res.status(500).json({ message: "Failed to respond to crew invite." });
    }
  });

  app.post("/api/crews/leave", async (req, res) => {
    try {
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;

      const myMembership = await storage.getAcceptedCrewMembership(myId);
      if (!myMembership) return res.status(400).json({ message: "You're not in a crew." });

      if (myMembership.role === "founder") {
        const otherMembers = (await storage.getCrewMembersForCrew(myMembership.crewId)).filter(m => m.id !== myMembership.id);
        if (otherMembers.length === 0) {
          // Last person out — the crew has no one left, delete it entirely.
          await storage.deleteCrew(myMembership.crewId);
        } else {
          // Promote whoever joined earliest so the crew isn't left without
          // a founder. createdAt isn't guaranteed sorted from the query, so
          // sort defensively here.
          const nextFounder = otherMembers.sort((a, b) => (new Date(a.createdAt as any).getTime()) - (new Date(b.createdAt as any).getTime()))[0];
          await storage.updateCrewMemberRole(nextFounder.id, "founder");
          await storage.updateCrewFounder(myMembership.crewId, nextFounder.supabaseUserId);
          await storage.deleteCrewMember(myMembership.id);
        }
      } else {
        await storage.deleteCrewMember(myMembership.id);
      }
      res.json({ ok: true });
    } catch (e) {
      console.error("POST /api/crews/leave error:", e);
      res.status(500).json({ message: "Failed to leave crew." });
    }
  });

  app.post("/api/crews/remove", async (req, res) => {
    try {
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;
      const { supabaseUserId } = req.body || {};
      if (!supabaseUserId) return res.status(400).json({ message: "supabaseUserId required." });

      const myMembership = await storage.getAcceptedCrewMembership(myId);
      if (!myMembership || myMembership.role !== "founder") return res.status(403).json({ message: "Only the founder can remove members." });
      if (supabaseUserId === myId) return res.status(400).json({ message: "Use leave instead of removing yourself." });

      const target = await storage.getCrewMembershipForPair(myMembership.crewId, supabaseUserId);
      if (!target || target.status !== "accepted") return res.status(404).json({ message: "That person isn't in your crew." });

      await storage.deleteCrewMember(target.id);
      res.json({ ok: true });
    } catch (e) {
      console.error("POST /api/crews/remove error:", e);
      res.status(500).json({ message: "Failed to remove crew member." });
    }
  });

  app.post("/api/crews/disband", async (req, res) => {
    try {
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;

      const myMembership = await storage.getAcceptedCrewMembership(myId);
      if (!myMembership || myMembership.role !== "founder") return res.status(403).json({ message: "Only the founder can disband the crew." });

      await storage.deleteCrew(myMembership.crewId);
      res.json({ ok: true });
    } catch (e) {
      console.error("POST /api/crews/disband error:", e);
      res.status(500).json({ message: "Failed to disband crew." });
    }
  });

  // Feature: Game history + share. "Mine" requires sign-in (same as
  // friends) since it's keyed off participantSupabaseUserIds. The
  // individual recap fetch below is deliberately public — that's what
  // makes a Discord/WhatsApp link actually openable by someone who wasn't
  // in the match and isn't signed in, same as a room join link.
  app.get("/api/recaps", async (req, res) => {
    try {
      // Security fix (#4, extended): personal game-history list — was
      // using getVerifiedSupabaseUserId, which doesn't prove this app's
      // own 2FA step was completed. Home.tsx calls this via authFetchJson,
      // which already attaches x-mfa-token for every caller, so no client
      // change was needed here. (Not to be confused with
      // /api/recaps/:shareId just below, which is intentionally public
      // with no auth check at all — that one must stay untouched.)
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const myId = auth.supabaseUserId;
      const recaps = await storage.getRecapsForUser(myId);
      res.json({ recaps });
    } catch (e) {
      console.error("GET /api/recaps error:", e);
      res.status(500).json({ message: "Failed to load game history." });
    }
  });

  app.get("/api/recaps/:shareId", async (req, res) => {
    try {
      const recap = await storage.getRecapByShareId(req.params.shareId.toUpperCase());
      if (!recap) return res.status(404).json({ message: "Recap not found." });
      res.json({ recap });
    } catch (e) {
      console.error("GET /api/recaps/:shareId error:", e);
      res.status(500).json({ message: "Failed to load recap." });
    }
  });

  app.get("/api/leaderboard", async (_req, res) => {
    try {
      const entries = await storage.getLeaderboard();
      res.json(entries);
    } catch (e) {
      console.error("Leaderboard error", e);
      res.status(500).json({ error: "Failed to load leaderboard" });
    }
  });

  app.post("/api/reset-leaderboard", async (req, res) => {
    try {
      const providedSecret = req.headers["x-admin-secret"];
      const expectedSecret = process.env.ADMIN_SECRET;
      if (!expectedSecret) {
        return res.status(503).json({ error: "Admin actions are disabled: ADMIN_SECRET is not configured." });
      }
      if (providedSecret !== expectedSecret) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      await storage.resetLeaderboard();
      res.json({ success: true });
    } catch (e: any) {
      console.error("Reset leaderboard error", e);
      res.status(500).json({ error: e?.message || "Failed to reset leaderboard" });
    }
  });

  // Remove a single user from the leaderboard by name, instead of wiping everyone.
  // curl -X POST https://mafia-verse.onrender.com/api/leaderboard/delete-user \
  //   -H "x-admin-secret: <ADMIN_SECRET>" -H "Content-Type: application/json" \
  //   -d '{"name":"ExactPlayerName"}'
  // Multiple names: -d '{"name":"PlayerOne, PlayerTwo, PlayerThree"}'
  // Note: this resets the matching player's wins/gamesPlayed/achievements to
  // zero in the `players` table — the same table the leaderboard is actually
  // built from — rather than deleting an account. getLeaderboard() already
  // excludes anyone with 0 games played, so this removes them from the board.
  app.post("/api/leaderboard/delete-user", async (req, res) => {
    try {
      const providedSecret = req.headers["x-admin-secret"];
      const expectedSecret = process.env.ADMIN_SECRET;
      if (!expectedSecret) {
        return res.status(503).json({ error: "Admin actions are disabled: ADMIN_SECRET is not configured." });
      }
      if (providedSecret !== expectedSecret) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const rawName = (req.body?.name || "").trim();
      if (!rawName) {
        return res.status(400).json({ error: "Missing 'name' in request body." });
      }
      // Accept either a single name or a comma-separated list of names.
      const names = Array.from(new Set(rawName.split(",").map((n: string) => n.trim()).filter((n: string) => n.length > 0)));
      if (names.length === 0) {
        return res.status(400).json({ error: "Missing 'name' in request body." });
      }

      const resetNames: string[] = [];
      const notFoundNames: string[] = [];
      const failedNames: { name: string; error: string }[] = [];
      for (const name of names) {
        try {
          const count = await storage.resetPlayerStatsByName(name);
          if (count === 0) {
            notFoundNames.push(name);
          } else {
            resetNames.push(name);
          }
        } catch (nameErr: any) {
          // One name's failure shouldn't abort the rest of the batch.
          console.error(`Reset leaderboard stats error for "${name}"`, nameErr);
          failedNames.push({ name, error: nameErr?.cause?.message || nameErr?.message || "Unknown error" });
        }
      }

      if (resetNames.length === 0 && failedNames.length > 0 && notFoundNames.length === 0) {
        return res.status(500).json({ error: "Failed to reset all requested users.", failed: failedNames });
      }
      if (resetNames.length === 0 && failedNames.length === 0) {
        return res.status(404).json({ error: `No leaderboard player found for: ${notFoundNames.join(", ")}` });
      }
      res.json({
        success: true,
        reset: resetNames,
        ...(notFoundNames.length > 0 ? { notFound: notFoundNames } : {}),
        ...(failedNames.length > 0 ? { failed: failedNames } : {}),
      });
    } catch (e: any) {
      console.error("Reset leaderboard stats error", e);
      res.status(500).json({ error: e?.cause?.message || e?.message || "Failed to reset user" });
    }
  });

  // Stripe checkout: Credit Packs
  // Server-side price catalog — the client can request a credits amount, but
  // the actual charge is always looked up here, never taken from the request
  // body. This is what stops someone from POSTing an arbitrary `amount`.
  const CREDIT_PACK_CATALOG: Record<number, number> = {
    100: 99,
    550: 499,
    1200: 999,
    3000: 2499,
  };

  app.post("/api/stripe/credit-checkout", async (req, res) => {
    try {
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.status === 401 && auth.message === "2FA verification required" ? auth.message : "Sign in to purchase credits." });
      const { supabaseUserId } = auth;

      const { credits } = req.body;
      const amount = CREDIT_PACK_CATALOG[credits];
      if (!amount) return res.status(400).json({ message: "Invalid credit pack" });

      const { getUncachableStripeClient } = await import("./stripeClient");
      const stripe = await getUncachableStripeClient();
      const origin = req.headers.origin || `https://${req.headers.host}` || "http://localhost:5000";

      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        payment_method_types: ["card"],
        line_items: [{ price_data: { currency: "usd", product_data: { name: `${credits} Credits` }, unit_amount: amount }, quantity: 1 }],
        metadata: { item: "credits", amount: String(credits), supabaseUserId },
        success_url: `${origin}/store?success=true&item=credits&amount=${credits}`,
        cancel_url: `${origin}/store?canceled=true`,
      });

      res.json({ url: session.url, sessionId: session.id });
    } catch (err: any) {
      console.error("Stripe credit checkout error:", err);
      res.status(500).json({ message: err?.message || "Checkout failed" });
    }
  });

  // Stripe checkout: Syndicate Pass
  app.post("/api/stripe/syndicate-checkout", async (req, res) => {
    try {
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.status === 401 && auth.message === "2FA verification required" ? auth.message : "Sign in to purchase the Syndicate Pass." });
      const { supabaseUserId } = auth;

      const { getUncachableStripeClient } = await import("./stripeClient");
      const stripe = await getUncachableStripeClient();
      const origin = req.headers.origin || `https://${req.headers.host}` || "http://localhost:5000";

      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        payment_method_types: ["card"],
        line_items: [{ price_data: { currency: "usd", product_data: { name: "The Syndicate Pass" }, unit_amount: 499 }, quantity: 1 }],
        metadata: { item: "syndicate", supabaseUserId },
        success_url: `${origin}/store?success=true&item=syndicate`,
        cancel_url: `${origin}/store?canceled=true`,
      });

      res.json({ url: session.url, sessionId: session.id });
    } catch (err: any) {
      console.error("Stripe syndicate checkout error:", err);
      res.status(500).json({ message: err?.message || "Checkout failed" });
    }
  });

  // Stripe checkout: Tips — amount is intentionally user-chosen (it's a tip),
  // just enforce a sane minimum. Still requires a real signed-in account so
  // the payment can be attributed to someone.
  app.post("/api/stripe/tip-checkout", async (req, res) => {
    try {
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.status === 401 && auth.message === "2FA verification required" ? auth.message : "Sign in to send a tip." });
      const { supabaseUserId } = auth;

      const { amount } = req.body;
      if (!amount || amount < 100) return res.status(400).json({ message: "Minimum tip is $1.00" });

      const { getUncachableStripeClient } = await import("./stripeClient");
      const stripe = await getUncachableStripeClient();
      const origin = req.headers.origin || `https://${req.headers.host}` || "http://localhost:5000";

      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        payment_method_types: ["card"],
        line_items: [{ price_data: { currency: "usd", product_data: { name: "Support the Game" }, unit_amount: amount }, quantity: 1 }],
        metadata: { item: "tip", amount: String(amount), supabaseUserId },
        success_url: `${origin}/store?success=true&item=tip&amount=${amount}`,
        cancel_url: `${origin}/store?canceled=true`,
      });

      res.json({ url: session.url, sessionId: session.id });
    } catch (err: any) {
      console.error("Stripe tip checkout error:", err);
      res.status(500).json({ message: err?.message || "Checkout failed" });
    }
  });

  // Public config
  app.get("/api/config", (_req, res) => {
    res.json({
      supabaseUrl: process.env.SUPABASE_URL || "",
      supabaseAnonKey: process.env.SUPABASE_ANON_KEY || "",
    });
  });

  // Get player credits from DB
  app.get("/api/players/:sessionId/credits", async (req, res) => {
    try {
      const { sessionId } = req.params;
      const roomCode = req.query.roomCode as string;
      if (!sessionId || !roomCode) return res.status(400).json({ credits: 0 });
      const room = await storage.getRoomByCode(roomCode);
      if (!room) return res.status(404).json({ credits: 0 });
      const players = await storage.getPlayersInRoom(room.id);
      const player = players.find((p) => p.sessionId === sessionId);
      if (!player) return res.status(404).json({ credits: 0 });
      res.json({ credits: (player as any).credits ?? 0 });
    } catch {
      res.status(500).json({ credits: 0 });
    }
  });

  const adClaimLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 20, // limit repeated claim attempts to reduce DB pressure
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
      const userId = req.header("x-user-id");
      return userId || req.ip || "unknown";
    },
  });

  // Check ad claim status for today (server-side rate limit check, tied to account)
  app.get("/api/ad-claim/status", async (req, res) => {
    try {
      // Security fix (#4, extended): read-only, paired with the matching
      // client fix in AdRewards.tsx.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message, claimsToday: 0, remaining: 0 });
      const supabaseUserId = auth.supabaseUserId;

      const today = new Date().toISOString().split("T")[0];
      const client = await pool.connect();
      try {
        const result = await client.query(
          "SELECT claim_count FROM ad_claims WHERE supabase_user_id = $1 AND claim_date = $2",
          [supabaseUserId, today]
        );
        const count = result.rows[0]?.claim_count ?? 0;
        res.json({ claimsToday: count, remaining: Math.max(0, 5 - count) });
      } finally {
        client.release();
      }
    } catch {
      res.json({ claimsToday: 0, remaining: 5 });
    }
  });

  // Claim free ad credits — enforced server-side 5/day limit, tied to the signed-in account
  app.post("/api/ad-claim", adClaimLimiter, async (req, res) => {
    try {
      // Security fix (#4, extended): grants real credits — paired with the
      // matching client fix in AdRewards.tsx.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const supabaseUserId = auth.supabaseUserId;
      const { roomCode } = req.body;

      const today = new Date().toISOString().split("T")[0];
      const MAX_DAILY = 5;
      const REWARD = 5;

      const client = await pool.connect();
      try {
        const check = await client.query(
          "SELECT claim_count FROM ad_claims WHERE supabase_user_id = $1 AND claim_date = $2",
          [supabaseUserId, today]
        );
        const currentCount = check.rows[0]?.claim_count ?? 0;

        if (currentCount >= MAX_DAILY) {
          return res.status(429).json({ message: "Daily limit reached. Try again tomorrow." });
        }

        await client.query(
          `INSERT INTO ad_claims (session_id, supabase_user_id, claim_date, claim_count, last_claim_at)
           VALUES ($1, $1, $2, 1, now())
           ON CONFLICT (session_id, claim_date)
           DO UPDATE SET claim_count = ad_claims.claim_count + 1, last_claim_at = now()`,
          [supabaseUserId, today]
        );

        const newCount = currentCount + 1;
        const totalCredits = await addAccountCredits(supabaseUserId, REWARD);

        // Also award to the in-room player row if room context available, so the
        // room's own credit display stays consistent with the account wallet.
        if (roomCode) {
          try {
            const room = await storage.getRoomByCode(roomCode as string);
            if (room) {
              const players = await storage.getPlayersInRoom(room.id);
              const player = players.find((p) => (p as any).supabaseUserId === supabaseUserId);
              if (player) {
                const currentPlayerCredits = (player as any).credits ?? 0;
                await storage.updatePlayer(player.id, { credits: currentPlayerCredits + REWARD } as any);
              }
            }
          } catch {
            // Non-fatal
          }
        }

        res.json({ success: true, creditsAwarded: REWARD, claimsToday: newCount, remaining: Math.max(0, MAX_DAILY - newCount), totalCredits });
      } finally {
        client.release();
      }
    } catch (e: any) {
      console.error("Ad claim error:", e.message);
      res.status(500).json({ message: "Failed to process claim" });
    }
  });

  // --- Daily login-streak rewards, tied to the signed-in account ---
  app.get("/api/rewards/daily/status", async (req, res) => {
    try {
      // Security fix (#4, extended): read-only, but paired with the same
      // upgrade on the claim route and the matching client fix in
      // DailyRewards.tsx (adds the x-mfa-token header here too).
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const supabaseUserId = auth.supabaseUserId;

      const today = new Date().toISOString().split("T")[0];
      const client = await pool.connect();
      try {
        const result = await client.query(
          "SELECT current_streak, longest_streak, last_claim_date FROM daily_streaks WHERE supabase_user_id = $1",
          [supabaseUserId]
        );
        const row = result.rows[0] || { current_streak: 0, longest_streak: 0, last_claim_date: null };
        res.json({
          current: row.current_streak,
          longest: row.longest_streak,
          canClaim: row.last_claim_date !== today,
        });
      } finally {
        client.release();
      }
    } catch (e: any) {
      console.error("Daily status error:", e.message);
      res.status(500).json({ message: "Failed to load streak status" });
    }
  });

  app.post("/api/rewards/daily/claim", async (req, res) => {
    try {
      // Security fix (#4, extended): claiming grants real credits — was
      // using getVerifiedSupabaseUserId, which doesn't prove this app's
      // own 2FA step was completed. Paired with the matching client fix
      // in DailyRewards.tsx (adds the x-mfa-token header).
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const supabaseUserId = auth.supabaseUserId;
      const { day } = req.body;

      const DAILY_CREDITS = [5, 7, 10, 5, 7, 10, 15];
      const dayNum = parseInt(day, 10);
      if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 7) {
        return res.status(400).json({ message: "Invalid day" });
      }

      const today = new Date().toISOString().split("T")[0];
      const client = await pool.connect();
      try {
        const result = await client.query(
          "SELECT current_streak, longest_streak, last_claim_date FROM daily_streaks WHERE supabase_user_id = $1",
          [supabaseUserId]
        );
        const row = result.rows[0] || { current_streak: 0, longest_streak: 0, last_claim_date: null };

        if (row.last_claim_date === today) {
          return res.status(429).json({ message: "Already claimed today." });
        }
        if (dayNum !== row.current_streak + 1) {
          return res.status(400).json({ message: "Out of sequence claim." });
        }

        const reward = DAILY_CREDITS[dayNum - 1];
        const newStreak = dayNum >= 7 ? 0 : dayNum;
        const newLongest = Math.max(row.longest_streak, dayNum);

        await client.query(
          `INSERT INTO daily_streaks (supabase_user_id, current_streak, longest_streak, last_claim_date)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (supabase_user_id) DO UPDATE SET current_streak = $2, longest_streak = $3, last_claim_date = $4`,
          [supabaseUserId, newStreak, newLongest, today]
        );

        const totalCredits = await addAccountCredits(supabaseUserId, reward);
        res.json({ success: true, creditsAwarded: reward, current: newStreak, longest: newLongest, totalCredits });
      } finally {
        client.release();
      }
    } catch (e: any) {
      console.error("Daily claim error:", e.message);
      res.status(500).json({ message: "Failed to process claim" });
    }
  });

  // --- Rating, tied to the signed-in account (credits only awarded once, ever) ---
  app.get("/api/rewards/rating", async (req, res) => {
    try {
      // Security fix (#4, extended): read-only, but paired with the same
      // upgrade on the POST route and the matching client fix in
      // RatingSystem.tsx (adds the x-mfa-token header here too).
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const supabaseUserId = auth.supabaseUserId;

      const client = await pool.connect();
      try {
        const result = await client.query(
          "SELECT stars, rated_at, last_edit_at FROM ratings WHERE supabase_user_id = $1",
          [supabaseUserId]
        );
        const row = result.rows[0];
        res.json(row ? { stars: row.stars, ratedAt: row.rated_at, lastEditAt: row.last_edit_at } : null);
      } finally {
        client.release();
      }
    } catch (e: any) {
      console.error("Rating status error:", e.message);
      res.status(500).json({ message: "Failed to load rating" });
    }
  });

  app.post("/api/rewards/rating", async (req, res) => {
    try {
      // Security fix (#4, extended): a first rating grants real credits —
      // was using getVerifiedSupabaseUserId, which doesn't prove this
      // app's own 2FA step was completed. Paired with the matching client
      // fix in RatingSystem.tsx (adds the x-mfa-token header).
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const supabaseUserId = auth.supabaseUserId;
      const { stars } = req.body;
      const starsNum = parseInt(stars, 10);
      if (!Number.isInteger(starsNum) || starsNum < 1 || starsNum > 5) {
        return res.status(400).json({ message: "Invalid rating" });
      }

      const EDIT_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
      const REWARD_CREDITS = 5;
      const now = new Date();

      const client = await pool.connect();
      try {
        const existing = await client.query(
          "SELECT rated_at, last_edit_at FROM ratings WHERE supabase_user_id = $1",
          [supabaseUserId]
        );
        const row = existing.rows[0];
        const isFirstRating = !row;

        if (row) {
          const msSinceEdit = now.getTime() - new Date(row.last_edit_at).getTime();
          if (msSinceEdit < EDIT_COOLDOWN_MS) {
            const daysLeft = Math.ceil((EDIT_COOLDOWN_MS - msSinceEdit) / (24 * 60 * 60 * 1000));
            return res.status(429).json({ message: `You can update your rating in ${daysLeft} day(s).` });
          }
        }

        await client.query(
          `INSERT INTO ratings (supabase_user_id, stars, rated_at, last_edit_at)
           VALUES ($1, $2, $3, $3)
           ON CONFLICT (supabase_user_id) DO UPDATE SET stars = $2, last_edit_at = $3`,
          [supabaseUserId, starsNum, now.toISOString()]
        );

        let totalCredits: number | undefined;
        if (isFirstRating) {
          totalCredits = await addAccountCredits(supabaseUserId, REWARD_CREDITS);
        }

        res.json({ success: true, isFirstRating, creditsAwarded: isFirstRating ? REWARD_CREDITS : 0, totalCredits });
      } finally {
        client.release();
      }
    } catch (e: any) {
      console.error("Rating submit error:", e.message);
      res.status(500).json({ message: "Failed to submit rating" });
    }
  });

  // --- Referrals, tied to signed-in accounts on both ends ---
  const rewardsReadLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 30, // max 30 requests per IP per minute
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many requests, please try again shortly." },
  });

  // Shows who this account has recently finished games with — a lightweight
  // building block toward a friends list, without a real friends system yet.
  app.get("/api/rewards/recent-players", rewardsReadLimiter, async (req, res) => {
    try {
      // Security fix (#4, extended): read-only, but paired with the
      // matching client fix in Home.tsx.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const supabaseUserId = auth.supabaseUserId;

      const client = await pool.connect();
      try {
        const result = await client.query(
          `SELECT DISTINCT ON (p2.supabase_user_id)
             p2.supabase_user_id AS "supabaseUserId", p2.name, p2.avatar, r.last_updated AS "lastPlayedAt"
           FROM players p1
           JOIN players p2 ON p2.room_id = p1.room_id AND p2.supabase_user_id IS NOT NULL AND p2.supabase_user_id != p1.supabase_user_id
           JOIN rooms r ON r.id = p1.room_id
           WHERE p1.supabase_user_id = $1 AND r.status = 'ended'
           ORDER BY p2.supabase_user_id, r.last_updated DESC
           LIMIT 20`,
          [supabaseUserId]
        );
        const recentPlayers = result.rows
          .sort((a, b) => new Date(b.lastPlayedAt).getTime() - new Date(a.lastPlayedAt).getTime())
          .slice(0, 8)
          // Security fix: this row includes other accounts' internal Supabase
          // user UUIDs (needed for the query above), but the client only ever
          // needs name/avatar to render an invite chip — never hand out
          // another account's ID, since that ID is exactly what an
          // unauthenticated caller could otherwise use as a target elsewhere.
          .map(({ name, avatar, lastPlayedAt }) => ({ name, avatar, lastPlayedAt }));
        res.json({ recentPlayers });
      } finally {
        client.release();
      }
    } catch (err) {
      console.error("GET recent-players error", err);
      res.status(500).json({ message: "Internal server error" });
    }
  });

  const referralStatusLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
  });

  app.get("/api/rewards/referral", referralStatusLimiter, async (req, res) => {
    try {
      // Security fix (#4, extended): generates/writes a new referral_links
      // row on first call (not purely read-only) — paired with the
      // matching client fix in ReferralSystem.tsx.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const supabaseUserId = auth.supabaseUserId;

      const client = await pool.connect();
      try {
        let codeResult = await client.query("SELECT code FROM referral_links WHERE supabase_user_id = $1", [supabaseUserId]);
        let code = codeResult.rows[0]?.code;
        if (!code) {
          code = Math.random().toString(36).substring(2, 8).toUpperCase();
          const deviceId = (req.query.deviceId as string) || null;
          await client.query(
            `INSERT INTO referral_links (supabase_user_id, code, signup_ip, signup_device_id) VALUES ($1, $2, $3, $4) ON CONFLICT (supabase_user_id) DO NOTHING`,
            [supabaseUserId, code, req.ip, deviceId]
          );
          const recheck = await client.query("SELECT code FROM referral_links WHERE supabase_user_id = $1", [supabaseUserId]);
          code = recheck.rows[0]?.code || code;
        }

        const claims = await client.query(
          "SELECT COUNT(*) FILTER (WHERE status = 'approved')::int AS approved, COUNT(*) FILTER (WHERE status = 'pending')::int AS pending FROM referral_claims WHERE referrer_user_id = $1",
          [supabaseUserId]
        );
        const approved = claims.rows[0]?.approved ?? 0;
        const pending = claims.rows[0]?.pending ?? 0;

        res.json({ code, invited: approved + pending, joined: approved, pending, totalCredits: approved * REFERRAL_CREDITS });
      } finally {
        client.release();
      }
    } catch (e: any) {
      console.error("Referral status error:", e.message);
      res.status(500).json({ message: "Failed to load referral info" });
    }
  });

  // Called once, right after a NEW account finishes signing up with a referral code.
  // Credits are NOT paid out here anymore — see the fraud-prevention note below.
  app.post("/api/rewards/referral/claim", async (req, res) => {
    try {
      // Security fix (#4, extended): this doesn't pay out credits directly
      // (see the fraud-prevention note above — that happens later, via
      // tryResolveReferralClaim), but it does create the pending claim
      // record tying a referrer to a new account, so it's worth the same
      // protection. requireVerifiedUser degrades safely here: a brand-new
      // signup can't have 2FA enabled yet, so this is a no-op for the
      // normal case and only matters if this function is ever reused for
      // an existing, already-2FA'd account.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const newSupabaseUserId = auth.supabaseUserId;
      const { code, deviceId } = req.body;
      if (!code) return res.status(400).json({ message: "Missing code" });

      const client = await pool.connect();
      try {
        const linkResult = await client.query("SELECT supabase_user_id, signup_ip, signup_device_id FROM referral_links WHERE code = $1", [code]);
        const referrerLink = linkResult.rows[0];
        const referrerId = referrerLink?.supabase_user_id;
        if (!referrerId) return res.status(404).json({ message: "Invalid referral code" });
        if (referrerId === newSupabaseUserId) return res.status(400).json({ message: "Can't refer yourself" });

        // Referral fraud prevention: the referred account only actually gets
        // credited once it's played REFERRAL_MIN_ACTIVE_GAMES games with real
        // participation (chat + votes) and nobody's flagged it as AFK — see
        // tryResolveReferralClaim, called after every game finishes. If this
        // signup is obviously the same person as the referrer (same IP or
        // same device), deny it outright right now instead of waiting.
        const sameIp = referrerLink.signup_ip && req.ip && referrerLink.signup_ip === req.ip;
        const sameDevice = referrerLink.signup_device_id && deviceId && referrerLink.signup_device_id === deviceId;
        const initialStatus = (sameIp || sameDevice) ? 'denied' : 'pending';

        try {
          await client.query(
            `INSERT INTO referral_claims (referrer_user_id, referred_user_id, status, signup_ip, signup_device_id)
             VALUES ($1, $2, $3, $4, $5)`,
            [referrerId, newSupabaseUserId, initialStatus, req.ip, deviceId || null]
          );
        } catch {
          // Unique constraint on referred_user_id — this account already claimed a referral before.
          return res.status(429).json({ message: "Referral already claimed" });
        }

        if (initialStatus === 'denied') {
          return res.json({ success: false, pending: false, message: "Referral could not be verified." });
        }

        res.json({
          success: true,
          pending: true,
          message: `Referral recorded — credits are awarded once you've played ${REFERRAL_MIN_ACTIVE_GAMES} games.`,
        });
      } finally {
        client.release();
      }
    } catch (e: any) {
      console.error("Referral claim error:", e.message);
      res.status(500).json({ message: "Failed to process referral" });
    }
  });

  // Authoritative account credit balance
  app.get("/api/account/credits", async (req, res) => {
    try {
      // Security fix (#4, extended): matches this route's existing
      // "fail open to 0" philosophy — an unauthenticated or not-yet-2FA'd
      // caller just sees 0 rather than an error, same as any other lookup
      // failure here. Paired with the matching client fix in Store.tsx.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.json({ credits: 0 });
      const supabaseUserId = auth.supabaseUserId;
      const client = await pool.connect();
      try {
        const result = await client.query("SELECT credits FROM account_credits WHERE supabase_user_id = $1", [supabaseUserId]);
        res.json({ credits: result.rows[0]?.credits ?? 0 });
      } finally {
        client.release();
      }
    } catch {
      res.json({ credits: 0 });
    }
  });

  // Authoritative Syndicate Pass ownership (#5 / #7 fix). Written by
  // webhookHandlers.ts on a verified `checkout.session.completed` event —
  // see handleAppSpecificEvent() there.
  app.get("/api/account/syndicate-pass", async (req, res) => {
    try {
      // Security fix (#4, extended): same fail-open reasoning as
      // /api/account/credits above. Paired with the matching client fix
      // in Store.tsx and Cosmetics.tsx.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.json({ active: false });
      const supabaseUserId = auth.supabaseUserId;
      const client = await pool.connect();
      try {
        const result = await client.query("SELECT active FROM account_syndicate_pass WHERE supabase_user_id = $1", [supabaseUserId]);
        res.json({ active: result.rows[0]?.active === true });
      } finally {
        client.release();
      }
    } catch {
      res.json({ active: false });
    }
  });

  // Security fix (#10): server-side loot table — this MUST mirror
  // client/src/components/LootCrate.tsx's LOOT_ITEMS exactly (same ids,
  // types, tiers, weights, credit amounts) since the client still uses its
  // own copy purely for display (names, icons, tier colors). If you add or
  // change an item in one, change it in the other, or client and server
  // odds will drift out of sync (not a security bug, just a confusing one).
  const LOOT_CRATE_COST = 15;
  const LOOT_ITEMS_SERVER: { id: string; type: string; tier: string; weight: number; credits?: number }[] = [
    { id: "lc_border_grey", type: "chat_border", tier: "common", weight: 5 },
    { id: "lc_border_olive", type: "chat_border", tier: "common", weight: 5 },
    { id: "lc_border_tan", type: "chat_border", tier: "common", weight: 5 },
    { id: "lc_border_navy", type: "chat_border", tier: "common", weight: 5 },
    { id: "lc_border_teal", type: "chat_border", tier: "common", weight: 5 },
    { id: "lc_border_mint", type: "chat_border", tier: "common", weight: 5 },
    { id: "lc_border_lav", type: "chat_border", tier: "common", weight: 5 },
    { id: "lc_border_coral", type: "chat_border", tier: "common", weight: 5 },
    { id: "lc_border_peach", type: "chat_border", tier: "common", weight: 5 },
    { id: "lc_border_ink", type: "chat_border", tier: "common", weight: 5 },
    { id: "lc_name_grey", type: "name_color", tier: "common", weight: 5 },
    { id: "lc_name_olive", type: "name_color", tier: "common", weight: 5 },
    { id: "lc_name_tan", type: "name_color", tier: "common", weight: 5 },
    { id: "lc_name_navy", type: "name_color", tier: "common", weight: 5 },
    { id: "lc_name_teal", type: "name_color", tier: "common", weight: 5 },
    { id: "lc_name_mint", type: "name_color", tier: "common", weight: 5 },
    { id: "lc_name_lav", type: "name_color", tier: "common", weight: 5 },
    { id: "lc_name_coral", type: "name_color", tier: "common", weight: 5 },
    { id: "lc_name_peach", type: "name_color", tier: "common", weight: 5 },
    { id: "lc_name_ink", type: "name_color", tier: "common", weight: 5 },
    { id: "lc_1c", credits: 1, type: "credits", tier: "common", weight: 10 },
    { id: "lc_2c", credits: 2, type: "credits", tier: "common", weight: 8 },
    { id: "lc_3c", credits: 3, type: "credits", tier: "common", weight: 6 },
    { id: "lc_4c", credits: 4, type: "credits", tier: "common", weight: 4 },
    { id: "lc_5c", credits: 5, type: "credits", tier: "common", weight: 3 },
    { id: "lc_border_gold", type: "chat_border", tier: "rare", weight: 4 },
    { id: "lc_border_silver", type: "chat_border", tier: "rare", weight: 4 },
    { id: "lc_border_bronze", type: "chat_border", tier: "rare", weight: 4 },
    { id: "lc_border_ruby", type: "chat_border", tier: "rare", weight: 4 },
    { id: "lc_border_sapphire", type: "chat_border", tier: "rare", weight: 4 },
    { id: "lc_border_emerald", type: "chat_border", tier: "rare", weight: 4 },
    { id: "lc_border_amethyst", type: "chat_border", tier: "rare", weight: 4 },
    { id: "lc_border_amber", type: "chat_border", tier: "rare", weight: 4 },
    { id: "lc_border_jade", type: "chat_border", tier: "rare", weight: 4 },
    { id: "lc_border_onyx", type: "chat_border", tier: "rare", weight: 4 },
    { id: "lc_name_gold", type: "name_color", tier: "rare", weight: 4 },
    { id: "lc_name_silver", type: "name_color", tier: "rare", weight: 4 },
    { id: "lc_name_bronze", type: "name_color", tier: "rare", weight: 4 },
    { id: "lc_name_ruby", type: "name_color", tier: "rare", weight: 4 },
    { id: "lc_name_sapphire", type: "name_color", tier: "rare", weight: 4 },
    { id: "lc_name_emerald", type: "name_color", tier: "rare", weight: 4 },
    { id: "lc_name_amethyst", type: "name_color", tier: "rare", weight: 4 },
    { id: "lc_name_amber", type: "name_color", tier: "rare", weight: 4 },
    { id: "lc_name_jade", type: "name_color", tier: "rare", weight: 4 },
    { id: "lc_name_onyx", type: "name_color", tier: "rare", weight: 4 },
    { id: "lc_frame_steel", type: "avatar_frame", tier: "rare", weight: 3 },
    { id: "lc_frame_bronze", type: "avatar_frame", tier: "rare", weight: 3 },
    { id: "lc_frame_silver", type: "avatar_frame", tier: "rare", weight: 3 },
    { id: "lc_frame_wood", type: "avatar_frame", tier: "rare", weight: 3 },
    { id: "lc_frame_ivy", type: "avatar_frame", tier: "rare", weight: 3 },
    { id: "lc_6c", credits: 6, type: "credits", tier: "rare", weight: 4 },
    { id: "lc_7c", credits: 7, type: "credits", tier: "rare", weight: 3 },
    { id: "lc_8c", credits: 8, type: "credits", tier: "rare", weight: 2 },
    { id: "lc_10c", credits: 10, type: "credits", tier: "rare", weight: 2 },
    { id: "lc_frame_diamond", type: "avatar_frame", tier: "epic", weight: 3 },
    { id: "lc_frame_fire", type: "avatar_frame", tier: "epic", weight: 3 },
    { id: "lc_frame_crown", type: "avatar_frame", tier: "epic", weight: 3 },
    { id: "lc_frame_ice", type: "avatar_frame", tier: "epic", weight: 3 },
    { id: "lc_frame_shadow", type: "avatar_frame", tier: "epic", weight: 3 },
    { id: "lc_frame_neon", type: "avatar_frame", tier: "epic", weight: 3 },
    { id: "lc_frame_goldleaf", type: "avatar_frame", tier: "epic", weight: 3 },
    { id: "lc_frame_cyber", type: "avatar_frame", tier: "epic", weight: 3 },
    { id: "lc_emote_gun", type: "emote", tier: "epic", weight: 2 },
    { id: "lc_emote_hood", type: "emote", tier: "epic", weight: 2 },
    { id: "lc_emote_cigar", type: "emote", tier: "epic", weight: 2 },
    { id: "lc_emote_glass", type: "emote", tier: "epic", weight: 2 },
    { id: "lc_emote_ring", type: "emote", tier: "epic", weight: 2 },
    { id: "lc_12c", credits: 12, type: "credits", tier: "epic", weight: 3 },
    { id: "lc_15c", credits: 15, type: "credits", tier: "epic", weight: 2 },
    { id: "lc_20c", credits: 20, type: "credits", tier: "epic", weight: 1 },
    { id: "lc_frame_dragon", type: "avatar_frame", tier: "legendary", weight: 2 },
    { id: "lc_frame_angel", type: "avatar_frame", tier: "legendary", weight: 2 },
    { id: "lc_frame_demon", type: "avatar_frame", tier: "legendary", weight: 2 },
    { id: "lc_frame_royal", type: "avatar_frame", tier: "legendary", weight: 2 },
    { id: "lc_frame_thorn", type: "avatar_frame", tier: "legendary", weight: 2 },
    { id: "lc_frame_legend", type: "avatar_frame", tier: "legendary", weight: 2 },
    { id: "lc_frame_ghost", type: "avatar_frame", tier: "legendary", weight: 2 },
    { id: "lc_frame_moon", type: "avatar_frame", tier: "legendary", weight: 2 },
    { id: "lc_frame_sun", type: "avatar_frame", tier: "legendary", weight: 2 },
    { id: "lc_frame_void", type: "avatar_frame", tier: "legendary", weight: 2 },
    { id: "lc_emote_kingpin", type: "emote", tier: "legendary", weight: 2 },
    { id: "lc_emote_enforcer", type: "emote", tier: "legendary", weight: 2 },
    { id: "lc_emote_mastermind", type: "emote", tier: "legendary", weight: 2 },
    { id: "lc_emote_don", type: "emote", tier: "legendary", weight: 2 },
    { id: "lc_emote_silencer", type: "emote", tier: "legendary", weight: 2 },
    { id: "lc_emote_legend", type: "emote", tier: "legendary", weight: 2 },
    { id: "lc_emote_myth", type: "emote", tier: "legendary", weight: 2 },
    { id: "lc_emote_boss", type: "emote", tier: "legendary", weight: 2 },
    { id: "lc_emote_godfather", type: "emote", tier: "legendary", weight: 2 },
    { id: "lc_emote_shadow", type: "emote", tier: "legendary", weight: 2 },
    { id: "lc_title_made", type: "title", tier: "legendary", weight: 2 },
    { id: "lc_title_capo", type: "title", tier: "legendary", weight: 2 },
    { id: "lc_title_consigliere", type: "title", tier: "legendary", weight: 2 },
    { id: "lc_title_underboss", type: "title", tier: "legendary", weight: 2 },
    { id: "lc_25c", credits: 25, type: "credits", tier: "legendary", weight: 2 },
    { id: "lc_30c", credits: 30, type: "credits", tier: "legendary", weight: 1 },
    { id: "lc_50c", credits: 50, type: "credits", tier: "legendary", weight: 1 },
    { id: "lc_frame_godfather", type: "avatar_frame", tier: "mythic", weight: 1 },
    { id: "lc_frame_immortal", type: "avatar_frame", tier: "mythic", weight: 1 },
    { id: "lc_frame_celestial", type: "avatar_frame", tier: "mythic", weight: 1 },
    { id: "lc_frame_doom", type: "avatar_frame", tier: "mythic", weight: 1 },
    { id: "lc_frame_phoenix", type: "avatar_frame", tier: "mythic", weight: 1 },
    { id: "lc_frame_eclipse", type: "avatar_frame", tier: "mythic", weight: 1 },
    { id: "lc_frame_nexus", type: "avatar_frame", tier: "mythic", weight: 1 },
    { id: "lc_frame_overlord", type: "avatar_frame", tier: "mythic", weight: 1 },
    { id: "lc_frame_titan", type: "avatar_frame", tier: "mythic", weight: 1 },
    { id: "lc_frame_omega", type: "avatar_frame", tier: "mythic", weight: 1 },
    { id: "lc_emote_omega", type: "emote", tier: "mythic", weight: 1 },
    { id: "lc_emote_overlord", type: "emote", tier: "mythic", weight: 1 },
    { id: "lc_emote_immortal", type: "emote", tier: "mythic", weight: 1 },
    { id: "lc_emote_celestial", type: "emote", tier: "mythic", weight: 1 },
    { id: "lc_emote_doom", type: "emote", tier: "mythic", weight: 1 },
    { id: "lc_title_don", type: "title", tier: "mythic", weight: 1 },
    { id: "lc_title_godfather", type: "title", tier: "mythic", weight: 1 },
    { id: "lc_title_overlord", type: "title", tier: "mythic", weight: 1 },
    { id: "lc_title_immortal", type: "title", tier: "mythic", weight: 1 },
    { id: "lc_100c", credits: 100, type: "credits", tier: "mythic", weight: 1 },
    { id: "lc_250c", credits: 250, type: "credits", tier: "mythic", weight: 1 },
  ];

  function rollLootServer() {
    const totalWeight = LOOT_ITEMS_SERVER.reduce((sum, i) => sum + i.weight, 0);
    let roll = Math.random() * totalWeight;
    for (const item of LOOT_ITEMS_SERVER) {
      roll -= item.weight;
      if (roll <= 0) return item;
    }
    return LOOT_ITEMS_SERVER[0];
  }

  app.post("/api/loot-crate/open", async (req, res) => {
    try {
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const { supabaseUserId } = auth;

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Lock this account's credit row for the duration of the
        // transaction so two rapid opens can't both read the same starting
        // balance and both succeed when only one crate was affordable.
        const balanceResult = await client.query(
          "SELECT credits FROM account_credits WHERE supabase_user_id = $1 FOR UPDATE",
          [supabaseUserId]
        );
        const currentCredits = balanceResult.rows[0]?.credits ?? 0;
        if (currentCredits < LOOT_CRATE_COST) {
          await client.query("ROLLBACK");
          return res.status(400).json({ message: "Not enough credits" });
        }

        const item = rollLootServer();
        let newCredits = currentCredits - LOOT_CRATE_COST;
        if (item.type === "credits") {
          newCredits += item.credits || 0;
        }

        await client.query(
          `INSERT INTO account_credits (supabase_user_id, credits) VALUES ($1, $2)
           ON CONFLICT (supabase_user_id) DO UPDATE SET credits = $2`,
          [supabaseUserId, newCredits]
        );
        if (item.type !== "credits") {
          await client.query(
            `INSERT INTO account_cosmetics_owned (supabase_user_id, item_id) VALUES ($1, $2)
             ON CONFLICT DO NOTHING`,
            [supabaseUserId, item.id]
          );
        }

        await client.query("COMMIT");
        res.json({ item: { id: item.id, type: item.type, tier: item.tier, credits: item.credits }, credits: newCredits });
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    } catch (err: any) {
      console.error("Loot crate open error:", err);
      res.status(500).json({ message: "Failed to open crate" });
    }
  });

  app.get("/api/account/cosmetics-owned", async (req, res) => {
    try {
      // Security fix (#4, extended): same fail-open reasoning as
      // /api/account/credits above. Paired with the matching client fix
      // in Cosmetics.tsx.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.json({ owned: [] });
      const supabaseUserId = auth.supabaseUserId;
      const client = await pool.connect();
      try {
        const result = await client.query("SELECT item_id FROM account_cosmetics_owned WHERE supabase_user_id = $1", [supabaseUserId]);
        res.json({ owned: result.rows.map((r: any) => r.item_id) });
      } finally {
        client.release();
      }
    } catch {
      res.json({ owned: [] });
    }
  });

  // Security fix (#8): win-gated cosmetics in Cosmetics.tsx were previously
  // pure localStorage — reading and decrementing `stats.wins` and writing
  // straight to `mafia_cosmetics` with no server involvement at all, so
  // anyone could unlock every item for free via devtools. This catalog
  // mirrors client/src/pages/Cosmetics.tsx's WIN_COSMETICS_META — if you
  // add/change an item in one, change it in the other, same caveat as
  // LOOT_ITEMS_SERVER above.
  //
  // Design note: `players.wins` (real match history) is intentionally never
  // decremented — instead, spending is tracked separately in
  // account_win_spending, and available balance = lifetime wins - spent
  // (see getAvailableWins below). Unlocking a 5-win item when you have
  // exactly 5 wins brings your available balance to 0, same as any other
  // currency — you need to win more real games to unlock the next item.
  const WIN_COSMETICS_SERVER: { id: string; cost: number }[] = [
    { id: "border_gold", cost: 5 },
    { id: "border_red", cost: 3 },
    { id: "border_blue", cost: 3 },
    { id: "name_color_gold", cost: 5 },
    { id: "name_color_red", cost: 3 },
    { id: "name_color_cyan", cost: 3 },
    { id: "frame_diamond", cost: 10 },
    { id: "frame_fire", cost: 8 },
    { id: "frame_crown", cost: 7 },
  ];

  // Design update: wins ARE spent now, same as credits. `players.wins` (real
  // match history) is never touched — instead we track how much of that
  // lifetime total has already been spent in account_win_spending, and the
  // available balance is the difference. Unlocking a 5-win item when you
  // have exactly 5 wins brings your available balance to 0; you need to win
  // more real games to unlock anything else.
  async function getWinsSummary(client: any, supabaseUserId: string): Promise<{ total: number; gamesPlayed: number; available: number; mvpCount: number }> {
    const totalResult = await client.query(
      "SELECT COALESCE(SUM(wins), 0)::int AS total, COALESCE(SUM(games_played), 0)::int AS games_played, COALESCE(SUM(mvp_count), 0)::int AS mvp_count FROM players WHERE supabase_user_id = $1",
      [supabaseUserId]
    );
    const total = totalResult.rows[0]?.total ?? 0;
    const gamesPlayed = totalResult.rows[0]?.games_played ?? 0;
    const mvpCount = totalResult.rows[0]?.mvp_count ?? 0;
    const spentResult = await client.query(
      "SELECT spent FROM account_win_spending WHERE supabase_user_id = $1",
      [supabaseUserId]
    );
    const spent = spentResult.rows[0]?.spent ?? 0;
    return { total, gamesPlayed, available: Math.max(0, total - spent), mvpCount };
  }
  async function getAvailableWins(client: any, supabaseUserId: string): Promise<number> {
    return (await getWinsSummary(client, supabaseUserId)).available;
  }

  app.get("/api/account/wins", async (req, res) => {
    try {
      // Security fix (#4, extended): fail-open reasoning same as
      // /api/account/credits etc. Paired with the matching client fix in
      // both Cosmetics.tsx and Profile.tsx (both call this route).
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.json({ wins: 0, totalWins: 0, gamesPlayed: 0, mvpCount: 0 });
      const supabaseUserId = auth.supabaseUserId;
      const client = await pool.connect();
      try {
        // Security fix: was returning only the spendable balance, which the
        // shop needs but Profile.tsx should NOT use as its "career wins"
        // stat — that balance drops every time a cosmetic is purchased,
        // which would make a lifetime achievement number go backwards.
        // `wins` (spendable, used by Cosmetics.tsx) and `totalWins` (never
        // decreases, for Profile.tsx) are now both exposed here so each
        // page can use the right one.
        const summary = await getWinsSummary(client, supabaseUserId);
        res.json({ wins: summary.available, totalWins: summary.total, gamesPlayed: summary.gamesPlayed, mvpCount: summary.mvpCount });
      } finally {
        client.release();
      }
    } catch {
      res.json({ wins: 0, totalWins: 0, gamesPlayed: 0, mvpCount: 0 });
    }
  });

  const buyWithWinsRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many purchase attempts. Please try again shortly." },
  });

  app.post("/api/account/cosmetics/buy-with-wins", buyWithWinsRateLimiter, async (req, res) => {
    try {
      // Security fix (#4, extended): this spends a real currency (wins)
      // just like the Stripe checkout routes spend real money — was using
      // getVerifiedSupabaseUserId, which only proves the password was
      // correct, not that this app's own 2FA step was completed. Paired
      // with the matching client fix in Cosmetics.tsx (adds the
      // x-mfa-token header) so this doesn't just start 401ing for anyone
      // with 2FA enabled.
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const { supabaseUserId } = auth;

      const { itemId } = req.body;
      const item = WIN_COSMETICS_SERVER.find((i) => i.id === itemId);
      if (!item) return res.status(400).json({ message: "Unknown item" });

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const existing = await client.query(
          "SELECT 1 FROM account_cosmetics_owned WHERE supabase_user_id = $1 AND item_id = $2",
          [supabaseUserId, itemId]
        );
        if ((existing.rowCount ?? 0) > 0) {
          await client.query("ROLLBACK");
          return res.json({ owned: true, itemId });
        }

        // Lock this account's spending row for the duration of the
        // transaction, same reasoning as the credits row lock in
        // /api/loot-crate/open — stops two rapid purchases both reading the
        // same starting balance and both succeeding when only one was
        // actually affordable.
        await client.query(
          `INSERT INTO account_win_spending (supabase_user_id, spent) VALUES ($1, 0)
           ON CONFLICT (supabase_user_id) DO NOTHING`,
          [supabaseUserId]
        );
        const spentResult = await client.query(
          "SELECT spent FROM account_win_spending WHERE supabase_user_id = $1 FOR UPDATE",
          [supabaseUserId]
        );
        const spent = spentResult.rows[0]?.spent ?? 0;
        const totalResult = await client.query(
          "SELECT COALESCE(SUM(wins), 0)::int AS total FROM players WHERE supabase_user_id = $1",
          [supabaseUserId]
        );
        const total = totalResult.rows[0]?.total ?? 0;
        const available = Math.max(0, total - spent);

        if (available < item.cost) {
          await client.query("ROLLBACK");
          return res.status(400).json({ message: "Not enough wins" });
        }

        await client.query(
          "UPDATE account_win_spending SET spent = spent + $2 WHERE supabase_user_id = $1",
          [supabaseUserId, item.cost]
        );
        await client.query(
          `INSERT INTO account_cosmetics_owned (supabase_user_id, item_id) VALUES ($1, $2)
           ON CONFLICT DO NOTHING`,
          [supabaseUserId, itemId]
        );
        await client.query("COMMIT");
        res.json({ owned: true, itemId, winsRemaining: available - item.cost });
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    } catch (err: any) {
      console.error("Buy-with-wins error:", err);
      res.status(500).json({ message: "Purchase failed" });
    }
  });

  // Security fix (#9): Store.tsx's "Underworld Stash" / "Syndicate Vault"
  // buttons used to validate the credit balance from localStorage and then
  // deduct locally with no server request at all — a user could trigger the
  // "unlocked" toast without ever spending a real, server-tracked credit.
  // This reuses the exact same row-locked deduct-then-grant transaction as
  // /api/loot-crate/open above, just at these two higher cost tiers, so both
  // paths share one source of truth for credits and item ownership.
  const STASH_DROP_COST: Record<string, number> = { underworld: 150, syndicate: 400 };

  app.post("/api/store/stash-drop", async (req, res) => {
    try {
      const auth = await requireVerifiedUser(req);
      if ("status" in auth) return res.status(auth.status).json({ message: auth.message });
      const { supabaseUserId } = auth;

      const { tier } = req.body;
      const cost = STASH_DROP_COST[tier];
      if (!cost) return res.status(400).json({ message: "Unknown tier" });

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const balanceResult = await client.query(
          "SELECT credits FROM account_credits WHERE supabase_user_id = $1 FOR UPDATE",
          [supabaseUserId]
        );
        const currentCredits = balanceResult.rows[0]?.credits ?? 0;
        if (currentCredits < cost) {
          await client.query("ROLLBACK");
          return res.status(400).json({ message: "Not enough credits" });
        }

        const item = rollLootServer();
        let newCredits = currentCredits - cost;
        if (item.type === "credits") {
          newCredits += item.credits || 0;
        }

        await client.query(
          `INSERT INTO account_credits (supabase_user_id, credits) VALUES ($1, $2)
           ON CONFLICT (supabase_user_id) DO UPDATE SET credits = $2`,
          [supabaseUserId, newCredits]
        );
        if (item.type !== "credits") {
          await client.query(
            `INSERT INTO account_cosmetics_owned (supabase_user_id, item_id) VALUES ($1, $2)
             ON CONFLICT DO NOTHING`,
            [supabaseUserId, item.id]
          );
        }

        await client.query("COMMIT");
        res.json({ item: { id: item.id, type: item.type, tier: item.tier, credits: item.credits }, credits: newCredits });
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    } catch (err: any) {
      console.error("Stash drop error:", err);
      res.status(500).json({ message: "Failed to open stash" });
    }
  });

  // Feedback endpoint
  app.post("/api/feedback", async (req, res) => {
    try {
      const feedbackSchema = z.object({
        topic: z.enum(["BUG_REPORT", "FEATURE_REQUEST", "DESIGN", "OTHER"]),
        message: z.string().min(1).max(2000),
        page: z.string().optional(),
      });
      const body = feedbackSchema.parse(req.body);
      console.log(`[FEEDBACK] [${body.topic}] ${body.page || "unknown"}: ${body.message.substring(0, 100)}${body.message.length > 100 ? "..." : ""}`);
      res.json({ success: true });
    } catch (e) {
      if (e instanceof z.ZodError) {
        res.status(400).json({ error: "Invalid feedback data", details: e.errors });
      } else {
        res.status(500).json({ error: "Failed to submit feedback" });
      }
    }
  });

  return httpServer;
}
