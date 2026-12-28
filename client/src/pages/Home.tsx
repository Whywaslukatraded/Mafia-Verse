import { useState, useEffect, useCallback } from "react";
import { useLocation } from "wouter";
import { useAuth } from "@/hooks/use-auth";
import { motion, AnimatePresence } from "framer-motion";
import { Search, Shield, Heart, User, Timer, Plus, Minus, Skull, Smile, Trophy, Settings, Sparkles, Gift, Tv, Users, Coins, Star, Copy, CircleCheck as CheckCircle2, X, UserPlus, Loader2, ShieldCheck, Crosshair, Landmark, Drama, Medal, BookOpen, Flame, History, Check, Share2, MessageCircleQuestion, FileCode2, LogIn } from "lucide-react";
import { ROLE_PRESETS, type RolePreset } from "@/lib/rolePresets";
import { useTranslation } from "react-i18next";
import { useCreateRoom, useJoinRoom } from "@/hooks/use-game";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { containsProfanity } from "@/lib/profanity";
import { DailyRewards } from "@/components/DailyRewards";
import { AdRewards } from "@/components/AdRewards";
import { RatingSystem } from "@/components/RatingSystem";
import { HowToPlay } from "@/components/HowToPlay";
import { getSupabase, isSupabaseReady } from "@/lib/supabase";
import { authFetchJson } from "@/lib/authFetch";
import { getDeviceId } from "@/lib/deviceId";

const AVATARS = [
  "👤", "🧛", "🕵️", "🏥", "🧟", "🐺", "🔪", "🩸", "🦉", "🕯️", "🎭", "🗝️",
  "🤡", "🤫", "☠️", "🪦", "🔍", "💊", "🌙", "☀️", "🧥", "🎩", "💼", "🧨",
  "🦾", "🧠", "🧬", "🕸️", "♟️", "🎲", "🥨", "🍺", "🍷", "🥃", "🍕", "🍔",
  "🥷", "🧙", "🧞", "🧜", "🧚", "🦇"
];

const ACCESSORIES = ["None", "🕶️", "👑", "🎓", "🎀", "🎩", "🎧", "🎭"];
const CLOTHING = ["None", "👔", "👗", "🧥", "🥋", "👕", "🦺", "🧣"];
const BGS = ["bg-primary/30", "bg-red-500/30", "bg-blue-500/30", "bg-emerald-500/30", "bg-amber-500/30", "bg-purple-500/30"];

const ACHIEVEMENTS = [
  { id: 'first_win', icon: '🩸' },
  { id: 'mafia_master', icon: '🍷' },
  { id: 'savior', icon: '💉' },
  { id: 'truth_seeker', icon: '🔍' },
  { id: 'survivor', icon: '🛡️' },
  { id: 'quick_thinker', icon: '⚡' },
  { id: 'ghost_whisperer', icon: '👻' },
  { id: 'night_owl', icon: '🦉' },
  { id: 'fashionista', icon: '👗' },
];

// ---- Quick Match filters: types + pure helpers --------------------------
// Optional roles are the ones a room may or may not have. Mafia and
// Civilian are in every room, so they are deliberately NOT filter options.
type PublicRoomRoles = {
  mafia: number; detective: number; doctor: number; bodyguard: number;
  vigilante: number; mayor: number; jester: number; civilian: number;
};
type PublicRoom = {
  code: string;
  roomName: string | null;
  status: string;
  freshStart?: boolean; // bot-only game that hasn't started yet: you'd watch from the first phase
  playerCount: number;
  maxPlayers: number;
  roles?: PublicRoomRoles;
};
type RoomTypeFilter = "any" | "real" | "spectate";
type OptionalRole = "detective" | "doctor" | "bodyguard" | "vigilante" | "mayor" | "jester";
const FILTER_ROLES: OptionalRole[] = ["detective", "doctor", "bodyguard", "vigilante", "mayor", "jester"];
const ROOM_ROLE_ORDER: Array<keyof PublicRoomRoles> = ["mafia", "detective", "doctor", "bodyguard", "vigilante", "mayor", "jester", "civilian"];

// "real" = a joinable lobby; "spectate" = an already-started, watch-only game.
function roomMatchesType(r: PublicRoom, type: RoomTypeFilter): boolean {
  if (type === "any") return true;
  return type === "real" ? r.status === "lobby" : r.status !== "lobby";
}
// A room matches only if it contains EVERY role the player picked.
function roomHasRoles(r: PublicRoom, wanted: OptionalRole[]): boolean {
  if (wanted.length === 0) return true;
  if (!r.roles) return false;
  const roles = r.roles;
  return wanted.every((role) => roles[role] > 0);
}
// Used only when nothing matches exactly. The room type stays a hard
// requirement; the roles are relaxed. Fewest missing wanted roles wins, then
// fewest unrequested extra roles (so "2 doctors" beats a room stuffed with
// everything), then playable lobbies over spectate-only. Ties keep list order.
function findClosestRoom(rooms: PublicRoom[], type: RoomTypeFilter, wanted: OptionalRole[]): { room: PublicRoom; missing: OptionalRole[] } | null {
  let best: { room: PublicRoom; missing: OptionalRole[] } | null = null;
  let bestKey: number[] = [];
  for (const room of rooms) {
    if (!roomMatchesType(room, type) || !room.roles) continue;
    const roles = room.roles;
    const missing = wanted.filter((role) => !(roles[role] > 0));
    const extras = FILTER_ROLES.filter((role) => roles[role] > 0 && !wanted.includes(role)).length;
    const key = [missing.length, extras, room.status === "lobby" ? 0 : 1];
    const better = !best || key[0] < bestKey[0] || (key[0] === bestKey[0] && (key[1] < bestKey[1] || (key[1] === bestKey[1] && key[2] < bestKey[2])));
    if (better) { best = { room, missing }; bestKey = key; }
  }
  return best;
}

function ReferralModal({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [, setLocation] = useLocation();
  const [copied, setCopied] = useState(false);
  const [supabaseUserId, setSupabaseUserId] = useState<string | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [loadingStats, setLoadingStats] = useState(true);
  const [code, setCode] = useState<string | null>(null);
  const [stats, setStats] = useState({ joined: 0, totalCredits: 0 });
  const [redeemCode, setRedeemCode] = useState("");
  const [redeeming, setRedeeming] = useState(false);
  const [redeemResult, setRedeemResult] = useState<{ ok: boolean; message: string } | null>(null);

  const loadStats = useCallback((id: string, token: string) => {
    setLoadingStats(true);
    return fetch(`/api/rewards/referral?supabaseUserId=${encodeURIComponent(id)}&deviceId=${encodeURIComponent(getDeviceId())}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(r => r.json())
      .then(data => {
        setCode(data.code ?? null);
        setStats({ joined: data.joined ?? data.invited ?? 0, totalCredits: data.totalCredits ?? 0 });
      })
      .catch(() => {})
      .finally(() => setLoadingStats(false));
  }, []);

  // The invite code and joined/credits counts are tied to the signed-in
  // account on the server — a code generated in localStorage never told
  // the server anything, so real friends signing up never counted.
  useEffect(() => {
    let cancelled = false;
    async function loadSession() {
      let attempts = 0;
      while (!isSupabaseReady() && attempts < 30) {
        await new Promise((r) => setTimeout(r, 100));
        attempts++;
      }
      if (!isSupabaseReady() || cancelled) { setCheckingAuth(false); setLoadingStats(false); return; }
      const supabase = getSupabase();
      const { data } = await supabase.auth.getSession();
      const id = data.session?.user?.id || null;
      const token = data.session?.access_token || null;
      if (cancelled) return;
      setSupabaseUserId(id);
      setAccessToken(token);
      setCheckingAuth(false);

      if (id && token) {
        await loadStats(id, token);
      } else {
        setLoadingStats(false);
      }
    }
    loadSession();
    return () => { cancelled = true; };
  }, [loadStats]);

  const link = code ? `${window.location.origin}/?ref=${code}` : "";

  const copy = () => {
    if (!link) return;
    navigator.clipboard.writeText(link).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  // Redeeming a code directly (typed in, not via link) works for any signed-in
  // account, new or existing — it doesn't depend on the invite link surviving
  // the page navigations between landing, login, and signup.
  const redeemCodeSubmit = useCallback(async () => {
    const trimmed = redeemCode.trim().toUpperCase();
    if (!trimmed || !supabaseUserId || !accessToken) return;
    setRedeeming(true);
    setRedeemResult(null);
    try {
      const res = await fetch("/api/rewards/referral/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ code: trimmed, deviceId: getDeviceId() }),
      });
      const data = await res.json();
      if (res.ok) {
        setRedeemCode("");
        if (data.credited) {
          setRedeemResult({ ok: true, message: t("home.referral.redeemSuccess", { count: 25 }) });
        } else {
          setRedeemResult({ ok: true, message: t("home.referral.redeemPending", { count: data.gamesNeeded ?? 3 }) });
        }
        if (data.totalCredits !== undefined) {
          try {
            const s = JSON.parse(localStorage.getItem("mafia_stats") || "{}");
            s.credits = data.totalCredits;
            localStorage.setItem("mafia_stats", JSON.stringify(s));
            window.dispatchEvent(new Event("storage"));
          } catch {}
        }
        await loadStats(supabaseUserId, accessToken);
      } else if (res.status === 429) {
        setRedeemResult({ ok: false, message: t("home.referral.redeemAlreadyUsed") });
      } else if (res.status === 400) {
        setRedeemResult({ ok: false, message: t("home.referral.redeemSelf") });
      } else if (res.status === 403) {
        setRedeemResult({ ok: false, message: t("home.referral.redeemSameDevice") });
      } else {
        setRedeemResult({ ok: false, message: t("home.referral.redeemInvalid") });
      }
    } catch {
      setRedeemResult({ ok: false, message: t("home.referral.redeemInvalid") });
    }
    setRedeeming(false);
  }, [redeemCode, supabaseUserId, accessToken, t, loadStats]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <motion.div
        initial={{ opacity: 0, scale: 0.9 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.9 }}
        className="relative bg-card border border-border rounded-2xl max-w-sm w-full shadow-2xl overflow-hidden"
      >
        <div className="bg-gradient-to-r from-emerald-500/20 via-teal-500/10 to-emerald-500/20 p-6 border-b border-border">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-emerald-500/20 flex items-center justify-center">
                <Users className="w-5 h-5 text-emerald-500" />
              </div>
              <div>
                <h2 className="text-lg font-bold text-foreground">{t("home.referral.title")}</h2>
                <p className="text-xs text-muted-foreground">{t("home.referral.subtitle")}</p>
              </div>
            </div>
            <button onClick={onClose} className="text-muted-foreground hover:text-foreground transition-colors">
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className="p-6 space-y-4">
          {checkingAuth || loadingStats ? (
            <div className="flex items-center justify-center py-10">
              <Loader2 className="w-6 h-6 text-muted-foreground animate-spin" />
            </div>
          ) : !supabaseUserId ? (
            <div className="text-center py-6 space-y-4">
              <UserPlus className="w-10 h-10 text-muted-foreground mx-auto" />
              <p className="text-sm font-bold text-foreground">Sign up to get your referral link</p>
              <p className="text-xs text-muted-foreground">Your invite link and credits are tied to your account, so guests can't refer friends.</p>
              <Button className="w-full" onClick={() => setLocation("/signup")}>
                Sign Up
              </Button>
            </div>
          ) : (
            <>
              <p className="text-sm text-muted-foreground leading-relaxed">
                {t("home.referral.shareDescription1")} <strong className="text-emerald-400">{t("home.referral.shareDescription2")}</strong>.
              </p>

              <div className="space-y-2">
                <Label className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide max-w-full break-words text-muted-foreground font-bold">{t("home.referral.yourInviteLink")}</Label>
                <div className="flex items-center gap-2">
                  <div className="flex-1 bg-muted/50 border border-border rounded-lg px-3 py-2 text-sm font-mono text-foreground truncate">
                    {link}
                  </div>
                  <Button size="sm" variant="outline" onClick={copy} className="shrink-0 gap-1">
                    {copied ? <CheckCircle2 className="w-4 h-4 text-emerald-500" /> : <Copy className="w-4 h-4" />}
                    {copied ? t("common.copied") : t("common.copy")}
                  </Button>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2 pt-2">
                {[
                  { label: t("home.referral.yourCode"), value: code, color: "text-emerald-400" },
                  { label: t("home.referral.reward"), value: "25 🪙", color: "text-amber-400" },
                  { label: t("home.referral.perFriend"), value: t("home.referral.each"), color: "text-blue-400" },
                ].map((item) => (
                  <div key={item.label} className="bg-muted/30 rounded-xl p-3 text-center border border-border">
                    <p className={`text-base font-black ${item.color}`}>{item.value}</p>
                    <p className="text-[9px] uppercase tracking-wider text-muted-foreground mt-0.5">{item.label}</p>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="bg-muted/30 rounded-xl p-3 text-center border border-border">
                  <p className="text-base font-black text-foreground">{stats.joined}</p>
                  <p className="text-[9px] uppercase tracking-wider text-muted-foreground mt-0.5">Joined</p>
                </div>
                <div className="bg-muted/30 rounded-xl p-3 text-center border border-border">
                  <p className="text-base font-black text-emerald-500">{stats.totalCredits}</p>
                  <p className="text-[9px] uppercase tracking-wider text-muted-foreground mt-0.5">Credits Earned</p>
                </div>
              </div>

              <div className="border-t border-border pt-4 space-y-2">
                <Label className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide max-w-full break-words text-muted-foreground font-bold">{t("home.referral.gotACode")}</Label>
                <div className="flex items-center gap-2">
                  <Input
                    value={redeemCode}
                    onChange={(e) => setRedeemCode(e.target.value.toUpperCase())}
                    placeholder={t("home.referral.codePlaceholder")}
                    maxLength={12}
                    className="font-mono"
                  />
                  <Button size="sm" onClick={redeemCodeSubmit} disabled={redeeming || !redeemCode.trim()} className="shrink-0">
                    {redeeming ? <Loader2 className="w-4 h-4 animate-spin" /> : t("home.referral.redeem")}
                  </Button>
                </div>
                {redeemResult && (
                  <p className={`text-xs text-center ${redeemResult.ok ? "text-emerald-400" : "text-red-400"}`}>
                    {redeemResult.message}
                  </p>
                )}
              </div>

              <p className="text-[10px] text-center text-muted-foreground px-2">
                Both you and your friend need to be signed up to earn the credits — they have to create an account using your link, not just play as a guest.
              </p>
            </>
          )}
        </div>
      </motion.div>
    </div>
  );
}

type RecapEntry = {
  shareId: string;
  roomCode: string;
  roomName: string | null;
  winner: "civilians" | "mafia" | "jester";
  roles: { id: number; name: string; role: string | null; avatar: string | null; isAlive: boolean }[];
  crowdFavorite: { name: string } | null;
  endedAt: string;
};

// Feature: Game history + share. Lists this account's past matches (a
// GameRecap is only ever created once per finished game, independent of the
// live room/player rows — see finalizeGameEnd in routes.ts) and lets any of
// them be shared via a public /recap/:shareId link. Mirrors Room.tsx's own
// share pattern exactly (Web Share API first, QR + copy-link modal as the
// fallback) so sharing a past match feels identical to sharing a room.
function GameHistoryPanel({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [recaps, setRecaps] = useState<RecapEntry[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [shareTarget, setShareTarget] = useState<RecapEntry | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);

  // Bug fix: on ANY fetch failure (a 401 while 2FA hadn't finished
  // verifying yet was a real, observed case — /api/recaps requires a valid
  // x-mfa-token, and this panel used to fetch immediately on mount with no
  // check that the session/2FA state had actually settled) this used to
  // leave `recaps` as its initial empty array, and the render below had no
  // way to tell "the request failed" apart from "this account genuinely has
  // zero finished games" — both looked exactly like "No finished games yet"
  // with only an easy-to-miss toast as the only sign anything went wrong.
  // loadFailed now renders a distinct message with a manual retry button.
  const loadRecaps = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const data = await authFetchJson<{ recaps: RecapEntry[] }>("/api/recaps");
      setRecaps(data.recaps);
    } catch (e: any) {
      setLoadFailed(true);
      toast({ title: t("history.loadError", "Couldn't load game history"), description: e.message, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }, [t, toast]);

  useEffect(() => {
    loadRecaps();
  }, [loadRecaps]);

  const recapUrl = (recap: RecapEntry) => `${window.location.origin}${window.location.pathname}#/recap/${recap.shareId}`;

  const shareRecap = async (recap: RecapEntry) => {
    const shareData = {
      title: t("history.shareTitle", "Mafia Verse — Match Recap"),
      text: recap.roomName || t("history.shareText", "Check out how this match went"),
      url: recapUrl(recap),
    };
    if (typeof navigator !== "undefined" && (navigator as any).share) {
      try {
        await (navigator as any).share(shareData);
        return;
      } catch (err) {
        if ((err as any)?.name === "AbortError") return;
      }
    }
    setShareTarget(recap);
  };

  const copyRecapLink = () => {
    if (!shareTarget) return;
    navigator.clipboard.writeText(recapUrl(shareTarget));
    setLinkCopied(true);
    toast({ title: t("common.copied", "Copied") });
    setTimeout(() => setLinkCopied(false), 2000);
  };

  const qrCodeUrl = shareTarget
    ? `https://api.qrserver.com/v1/create-qr-code/?size=220x220&margin=10&data=${encodeURIComponent(recapUrl(shareTarget))}`
    : "";

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-[150] flex items-center justify-center bg-background/90 backdrop-blur-xl px-4"
      onClick={onClose}
    >
      <motion.div
        initial={{ scale: 0.95, y: 20, opacity: 0 }}
        animate={{ scale: 1, y: 0, opacity: 1 }}
        exit={{ scale: 0.95, y: 20, opacity: 0 }}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-card border border-border rounded-2xl p-6 relative shadow-2xl max-h-[80vh] overflow-y-auto"
      >
        <button onClick={onClose} className="absolute top-3 right-3 text-muted-foreground hover:text-foreground" aria-label={t("common.close")}>
          <X className="w-5 h-5" />
        </button>
        <h3 className="font-serif font-bold text-xl text-primary mb-4 flex items-center gap-2">
          <History className="w-5 h-5" /> {t("history.title", "Game History")}
        </h3>

        {loading ? (
          <p className="text-sm text-muted-foreground">{t("common.loading", "Loading...")}</p>
        ) : loadFailed ? (
          <div className="text-center space-y-3">
            <p className="text-sm text-muted-foreground">{t("history.loadError", "Couldn't load game history")}</p>
            <Button size="sm" variant="outline" onClick={loadRecaps} data-testid="button-retry-game-history">
              {t("common.retry", "Try Again")}
            </Button>
          </div>
        ) : recaps.length === 0 ? (
          <p className="text-sm text-muted-foreground italic">{t("history.empty", "No finished games yet — play a match to see it here.")}</p>
        ) : (
          <div className="space-y-3">
            {recaps.map((r) => (
              <div key={r.shareId} className="bg-muted/50 rounded-xl p-3 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm font-bold text-foreground truncate">
                    {r.roomName || r.roomCode}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {r.winner === "jester" ? `🃏 ${t("room.jesterLabel")}` : r.winner === "mafia" ? `🔴 ${t("room.mafiaLabel")}` : `✨ ${t("room.civiliansLabel")}`}
                    {" · "}
                    {new Date(r.endedAt).toLocaleDateString()}
                  </div>
                </div>
                <Button size="sm" variant="outline" className="gap-2 shrink-0" onClick={() => shareRecap(r)} data-testid={`button-share-recap-${r.shareId}`}>
                  <Share2 className="w-4 h-4" />
                  {t("history.share", "Share")}
                </Button>
              </div>
            ))}
          </div>
        )}
      </motion.div>

      <AnimatePresence>
        {shareTarget && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[200] flex items-center justify-center bg-background/90 backdrop-blur-xl px-4"
            onClick={() => setShareTarget(null)}
          >
            <motion.div
              initial={{ scale: 0.9, y: 20, opacity: 0 }}
              animate={{ scale: 1, y: 0, opacity: 1 }}
              exit={{ scale: 0.9, y: 20, opacity: 0 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm bg-card border border-border rounded-2xl p-6 text-center relative shadow-2xl"
            >
              <button
                onClick={() => setShareTarget(null)}
                className="absolute top-3 right-3 text-muted-foreground hover:text-foreground transition-colors"
                aria-label={t("common.close")}
              >
                <X className="w-5 h-5" />
              </button>

              <h3 className="font-serif font-bold text-xl text-primary mb-1">{t("history.shareRecap", "Share This Match")}</h3>
              <p className="text-xs text-muted-foreground mb-5">{t("history.scanOrCopy", "Scan the code or copy the link")}</p>

              {qrCodeUrl && (
                <div className="flex justify-center mb-5">
                  <div className="bg-white p-3 rounded-xl">
                    <img src={qrCodeUrl} alt={t("history.recapQrCode", "Recap QR code")} width={180} height={180} className="rounded-lg" />
                  </div>
                </div>
              )}

              <Button onClick={copyRecapLink} variant="outline" className="w-full gap-2">
                {linkCopied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
                {linkCopied ? t("common.copied") : t("room.copyLink")}
              </Button>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

function RecentPlayers() {
  const { t } = useTranslation();
  const [supabaseUserId, setSupabaseUserId] = useState<string | null>(null);
  const [recentPlayers, setRecentPlayers] = useState<{ name: string; avatar: string }[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      let attempts = 0;
      while (!isSupabaseReady() && attempts < 30) {
        await new Promise((r) => setTimeout(r, 100));
        attempts++;
      }
      if (!isSupabaseReady() || cancelled) return;
      const supabase = getSupabase();
      const { data } = await supabase.auth.getSession();
      const id = data.session?.user?.id || null;
      const token = data.session?.access_token || null;
      if (cancelled || !id || !token) return;
      setSupabaseUserId(id);
      fetch(`/api/rewards/recent-players?supabaseUserId=${encodeURIComponent(id)}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          ...(localStorage.getItem("mafia_mfa_token") ? { "x-mfa-token": localStorage.getItem("mafia_mfa_token")! } : {}),
        },
      })
        .then(r => r.json())
        .then(data => { if (!cancelled) setRecentPlayers(data.recentPlayers || []); })
        .catch(() => {});
    }
    load();
    return () => { cancelled = true; };
  }, []);

  const invite = (name: string) => {
    const link = `${window.location.origin}`;
    navigator.clipboard.writeText(t("home.recentPlayers.inviteMessage", { name, link })).then(() => {
      setCopiedId(name);
      setTimeout(() => setCopiedId(null), 2000);
    });
  };

  if (!supabaseUserId || recentPlayers.length === 0) return null;

  return (
    <div className="mb-6">
      <p className="text-[10px] uppercase tracking-widest text-muted-foreground font-bold mb-2 px-1">{t("home.recentPlayers.title")}</p>
      <div className="flex gap-2 overflow-x-auto pb-1">
        {recentPlayers.map((rp, idx) => (
          <button
            key={`${rp.name}-${idx}`}
            onClick={() => invite(rp.name)}
            className="shrink-0 flex items-center gap-2 bg-card border border-border rounded-full pl-1.5 pr-3 py-1.5 hover:bg-muted transition-colors"
          >
            <span className="text-lg leading-none">{rp.avatar}</span>
            <span className="text-xs font-bold text-foreground">{rp.name}</span>
            <span className="text-[9px] uppercase tracking-wider text-emerald-400">
              {copiedId === rp.name ? t("common.copied") : t("home.recentPlayers.invite")}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

export default function Home() {
  const { t, i18n } = useTranslation();
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const createRoom = useCreateRoom();
  const joinRoom = useJoinRoom();
  const { user, isSignedIn, isLoading, signOut } = useAuth();

  // 2FA is optional — users can set it up in Settings if they want
  // No forced redirect on login

  const [activeTab, setActiveTab] = useState("join");
  const [joinCode, setJoinCode] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const joinParam = params.get("join");
    return joinParam ? joinParam.toUpperCase() : "";
  });
  // Feature: deliberate "Join as Spectator" — lets someone watch a room on
  // purpose instead of only ever spectating by accident (joining late).
  const [joinAsSpectator, setJoinAsSpectator] = useState(false);
  // Feature: no-spoiler spectator link. A room's share panel can copy a
  // link shaped "?join=CODE&spectate=nospoiler" — when that's present we
  // force spectator mode on (no point offering the checkbox, this link
  // only ever means "watch, roles hidden") and remember it so handleJoin
  // can pass noSpoilers: true through to the join call.
  const [joinNoSpoilers] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("spectate") === "nospoiler";
  });

  // Feature: public room browser + Quick Match.
  const [publicRooms, setPublicRooms] = useState<PublicRoom[]>([]);
  const [loadingPublicRooms, setLoadingPublicRooms] = useState(true);
  const [quickMatching, setQuickMatching] = useState(false);
  // Tap-to-toggle fallback for the role-breakdown tooltip, since touch
  // devices don't have a real :hover state. Only one open at a time.
  const [openRoleTooltipCode, setOpenRoleTooltipCode] = useState<string | null>(null);
  // Tap-to-show for achievement descriptions (hover doesn't exist on touch screens).
  const [openAchievementId, setOpenAchievementId] = useState<string | null>(null);
  useEffect(() => {
    if (!openAchievementId) return;
    const close = (e: Event) => {
      const el = e.target as HTMLElement | null;
      if (!el?.closest?.("[data-achievement]")) setOpenAchievementId(null);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [openAchievementId]);
  // Quick Match filters: room type + optional roles (a room must have all picked roles).
  const [roomTypeFilter, setRoomTypeFilter] = useState<RoomTypeFilter>("any");
  const [roleFilters, setRoleFilters] = useState<OptionalRole[]>([]);
  const filtersActive = roomTypeFilter !== "any" || roleFilters.length > 0;
  const matchingRooms = publicRooms.filter((r) => roomMatchesType(r, roomTypeFilter) && roomHasRoles(r, roleFilters));
  const closestRoom = filtersActive && matchingRooms.length === 0
    ? findClosestRoom(publicRooms, roomTypeFilter, roleFilters)
    : null;
  const toggleRoleFilter = (role: OptionalRole) =>
    setRoleFilters((prev) => (prev.includes(role) ? prev.filter((r) => r !== role) : [...prev, role]));
  const clearFilters = () => { setRoomTypeFilter("any"); setRoleFilters([]); };
  // Returns the fresh list (or null if the refresh failed) so Quick Match
  // can filter current data instead of whatever was loaded on page open.
  const loadPublicRooms = async (): Promise<PublicRoom[] | null> => {
    try {
      const res = await fetch("/api/rooms/public");
      const data = await res.json();
      const list: PublicRoom[] = data.rooms || [];
      setPublicRooms(list);
      return list;
    } catch {
      // Non-critical — the list just stays empty/stale rather than
      // surfacing a toast for what's essentially a background refresh.
      return null;
    } finally {
      setLoadingPublicRooms(false);
    }
  };
  // Bug fix: the room list was only fetched once, when the page opened. If
  // that happened while the server was still starting up (right after a
  // deploy, before it had created its bot games), the list stayed empty
  // until a manual refresh. Re-fetch every 15s while the tab is visible.
  useEffect(() => {
    loadPublicRooms();
    const id = setInterval(() => { if (!document.hidden) void loadPublicRooms(); }, 15000);
    return () => clearInterval(id);
  }, []);
  // Close the tapped-open role tooltip when tapping anywhere else.
  useEffect(() => {
    if (!openRoleTooltipCode) return;
    const closeIt = () => setOpenRoleTooltipCode(null);
    document.addEventListener("click", closeIt);
    return () => document.removeEventListener("click", closeIt);
  }, [openRoleTooltipCode]);
  const handleQuickMatch = async () => {
    if (!name) {
      toast({ title: t("home.needNameTitle", "Enter a name first"), variant: "destructive" });
      return;
    }
    // Filtered Quick Match: pick from rooms that really match. (Plain Quick
    // Match, and "Play" with no roles picked, still use the server path
    // below, which can also create a room when none are open.)
    if (roomTypeFilter === "spectate" || roleFilters.length > 0) {
      setQuickMatching(true);
      try {
        const fresh = await loadPublicRooms();
        const pool = (fresh ?? publicRooms).filter((r) => roomMatchesType(r, roomTypeFilter) && roomHasRoles(r, roleFilters));
        if (pool.length === 0) {
          toast({ title: t("home.filters.noMatch", "Sorry, no games have that.") });
          return;
        }
        // Prefer playable lobbies; fall back to watch-only games. Random pick
        // so everyone isn't funneled into the same room.
        const lobbies = pool.filter((r) => r.status === "lobby");
        // Watching: prefer bot games that haven't started yet, so you see the
        // game from the first phase instead of landing mid-game or at the end.
        const freshRooms = pool.filter((r) => r.freshStart);
        const choices = lobbies.length > 0 ? lobbies : (freshRooms.length > 0 ? freshRooms : pool);
        const pick = choices[Math.floor(Math.random() * choices.length)];
        await handleJoinPublicRoom(pick.code, pick.status !== "lobby");
      } finally {
        setQuickMatching(false);
      }
      return;
    }
    setQuickMatching(true);
    try {
      const supabase = getSupabase();
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      const res = await fetch("/api/rooms/quick-match", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ name: name.trim(), avatar, avatarConfig: config }),
      });
      // Bug fix: this used to call `res.json()` directly on the error path.
      // When the server replies with a non-JSON body — an HTML error page,
      // a proxy/edge error, or an empty body — `res.json()` itself throws,
      // and its error replaces the real one. On iOS Safari that throw reads
      // "The string did not match the expected pattern", which is why Quick
      // Match showed that instead of the actual failure. Read the body as
      // text first, try to parse it, and always keep the status code in the
      // message so the toast says something diagnosable on a device with no
      // console.
      const rawBody = await res.text();
      let parsedBody: any = null;
      try {
        parsedBody = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        parsedBody = null;
      }
      if (!res.ok) {
        const serverMessage = parsedBody?.message
          || (rawBody ? `${rawBody.slice(0, 120)}` : "no response body");
        throw new Error(`HTTP ${res.status} — ${serverMessage}`);
      }
      if (!parsedBody?.code) {
        throw new Error(`HTTP ${res.status} — unexpected response: ${rawBody.slice(0, 120) || "empty body"}`);
      }
      const result = parsedBody;
      // Bug fix: localStorage throws outright on iOS Safari when site data
      // is blocked (Lockdown Mode, "Block All Cookies", some private
      // sessions). That throw used to escape into the catch below and get
      // reported as a Quick Match failure even though the room was created
      // fine server-side. Storing the session is a convenience for
      // rejoining, not a requirement to enter the room, so failing to
      // store it must not block navigation.
      try {
        localStorage.setItem(`mafia_session_${result.code}`, result.sessionId);
        localStorage.setItem(`mafia_player_${result.code}`, result.playerId.toString());
      } catch {}
      setLocation(`/room/${result.code}`);
    } catch (err: any) {
      toast({ title: t("home.quickMatchFailed", "Quick Match failed"), description: err?.message, variant: "destructive" });
    } finally {
      setQuickMatching(false);
    }
  };
  const handleJoinPublicRoom = async (code: string, asSpectator: boolean) => {
    if (!name) {
      toast({ title: t("home.needNameTitle", "Enter a name first"), variant: "destructive" });
      return;
    }
    try {
      const res = await joinRoom.mutateAsync({ name, avatar, code, avatarConfig: config, asSpectator, supabaseUserId: user?.id } as any);
      // See the note in handleQuickMatch — a blocked localStorage on iOS
      // must not turn a successful join into a failure toast.
      try {
        localStorage.setItem(`mafia_session_${res.code}`, res.sessionId);
        localStorage.setItem(`mafia_player_${res.code}`, res.playerId.toString());
      } catch {}
      setLocation(`/room/${res.code}`);
    } catch (err: any) {
      toast({ title: t("home.failedToJoin", "Couldn't join that room"), description: err?.message, variant: "destructive" });
    }
  };

  const [showDailyRewards, setShowDailyRewards] = useState(false);
  const [showAdRewards, setShowAdRewards] = useState(false);
  const [showRating, setShowRating] = useState(false);
  const [showReferral, setShowReferral] = useState(false);
  const [showGameHistory, setShowGameHistory] = useState(false);
  const [showHowToPlay, setShowHowToPlay] = useState(() => {
    try {
      return !localStorage.getItem("mafia_seen_onboarding");
    } catch {
      return false;
    }
  });

  const closeHowToPlay = () => {
    setShowHowToPlay(false);
    try { localStorage.setItem("mafia_seen_onboarding", "1"); } catch {}
  };

  // If a room code was passed via ?join=CODE (from a shared room link),
  // make sure the Join tab is active so the pre-filled code is visible.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("join")) {
      setActiveTab("join");
    }
    if (params.get("spectate") === "nospoiler") {
      setJoinAsSpectator(true);
    }
  }, []);

  // The referral link points here (/?ref=CODE), but a new visitor has to
  // click through to Login and then Signup before an account actually
  // exists — and neither of those page navigations preserves the query
  // string. Stash the code the moment it shows up so Signup.tsx can still
  // find it once the user finally reaches the signup form.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ref = params.get("ref");
    if (ref) {
      sessionStorage.setItem("mafia_pending_ref", ref);
    }
  }, []);

  const safeParse = (key: string, fallback: any) => {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      if (typeof fallback === 'object' && fallback !== null) return JSON.parse(raw);
      return raw;
    } catch { return fallback; }
  };

  // Bug fix: this key was shared across every account that ever logged
  // into this browser, with no per-account scoping at all. Whichever
  // account's name was written here most recently stuck around for every
  // other account afterward too — e.g. logging into Account B after
  // Account A made Account A's profile show Account B's name on the next
  // visit, since nothing here ever distinguished whose name it actually
  // was. profileKey below scopes storage to the signed-in account (falls
  // back to the old shared key for a guest/anonymous session, where
  // there's no account to scope by anyway).
  const profileKey = (suffix: string) => (user?.id ? `mafia_profile_${suffix}:${user.id}` : `mafia_profile_${suffix}`);

  const [name, setName] = useState(() => {
    const raw = safeParse(profileKey("name"), "");
    return typeof raw === "string" ? raw : "";
  });
  const [avatar, setAvatar] = useState(() => {
    const raw = safeParse(profileKey("avatar"), AVATARS[0]);
    return typeof raw === "string" ? raw : AVATARS[0];
  });
  const [config, setConfig] = useState(() => {
    const raw = safeParse(profileKey("config"), { accessory: "None", clothing: "None", bg: BGS[0] });
    return raw && typeof raw === "object" ? raw : { accessory: "None", clothing: "None", bg: BGS[0] };
  });
  const [stats, setStats] = useState(() => {
    const raw = safeParse("mafia_stats", { wins: 0, gamesPlayed: 0, achievements: [] });
    if (raw && typeof raw === "object") return raw;
    return { wins: 0, gamesPlayed: 0, achievements: [] };
  });

  // Bug fix: a signed-in account's name should always reflect the real
  // account (see profile.tsx and Settings), not a per-device leftover.
  // This fetches the authoritative name from the server and — for a
  // logged-in account specifically — always applies it, rather than only
  // filling in an empty field. That guarantees switching accounts on one
  // browser can't leave one account displaying another's name.
  useEffect(() => {
    if (!isSignedIn || !user?.id) return;
    let cancelled = false;
    (async () => {
      try {
        const body = await authFetchJson<{ name?: string }>("/api/auth/sync-profile", { method: "POST" });
        if (cancelled) return;
        if (typeof body.name === "string" && body.name) setName(body.name);
      } catch {}
    })();
    return () => { cancelled = true; };
  }, [isSignedIn, user?.id]);

  useEffect(() => {
    localStorage.setItem(profileKey("name"), name);
    localStorage.setItem(profileKey("avatar"), avatar);
    localStorage.setItem(profileKey("config"), JSON.stringify(config));
  }, [name, avatar, config, user?.id]);

  useEffect(() => {
    const onStorage = () => {
      const saved = localStorage.getItem("mafia_stats");
      if (saved) setStats(JSON.parse(saved));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const [roomName, setRoomName] = useState("");
  // Public rooms are listed in the Find a Game browser / Quick Match; private
  // (unlisted) rooms are only joinable with the room code.
  const [isPublicRoom, setIsPublicRoom] = useState(true);
  const [showVoteResults, setShowVoteResultsState] = useState(() => {
    try {
      const saved = localStorage.getItem("mafia_last_room_settings");
      if (saved) return JSON.parse(saved).showVoteResults === true;
    } catch {}
    return true;
  });
  const [showRoleReveal, setShowRoleRevealState] = useState(() => {
    try {
      const saved = localStorage.getItem("mafia_last_room_settings");
      const parsed = saved ? JSON.parse(saved) : null;
      if (parsed && typeof parsed.showRoleReveal === "boolean") return parsed.showRoleReveal;
    } catch {}
    return true;
  });
  const setShowVoteResults = (val: boolean) => {
    setShowVoteResultsState(val);
    try {
      const saved = localStorage.getItem("mafia_last_room_settings");
      const prev = saved ? JSON.parse(saved) : {};
      localStorage.setItem("mafia_last_room_settings", JSON.stringify({ ...prev, showVoteResults: val }));
    } catch {}
  };
  const setShowRoleReveal = (val: boolean) => {
    setShowRoleRevealState(val);
    try {
      const saved = localStorage.getItem("mafia_last_room_settings");
      const prev = saved ? JSON.parse(saved) : {};
      localStorage.setItem("mafia_last_room_settings", JSON.stringify({ ...prev, showRoleReveal: val }));
    } catch {}
  };

  const DEFAULT_COUNTS = {
    mafia: 1, detective: 1, doctor: 1, civilian: 3,
    bodyguard: 0, vigilante: 0, mayor: 0, jester: 0,
    phaseDuration: 30, discussionDuration: 30, mafiaDuration: 15, doctorDuration: 15, detectiveDuration: 15,
    bodyguardDuration: 15, vigilanteDuration: 15,
  };
  // Hard floors so the game can't be configured with a 0s (or near-0s)
  // phase, which can crash/spiral the timer logic — 10s for discussion,
  // 5s for voting and every night-action phase. Role counts have no floor
  // beyond the existing 0.
  const DURATION_MIN: Partial<Record<keyof typeof DEFAULT_COUNTS, number>> = {
    phaseDuration: 5, discussionDuration: 10, mafiaDuration: 5, doctorDuration: 5,
    detectiveDuration: 5, bodyguardDuration: 5, vigilanteDuration: 5,
  };
  const clampDurations = (settings: typeof DEFAULT_COUNTS) => {
    const clamped = { ...settings };
    for (const key of Object.keys(DURATION_MIN) as (keyof typeof DEFAULT_COUNTS)[]) {
      const min = DURATION_MIN[key]!;
      if (clamped[key] < min) clamped[key] = min;
    }
    return clamped;
  };
  const [counts, setCounts] = useState(() => {
    try {
      const saved = localStorage.getItem("mafia_last_room_settings");
      // Clamp on load too — localStorage could still hold a sub-minimum
      // value saved before this floor was added.
      if (saved) return clampDurations({ ...DEFAULT_COUNTS, ...JSON.parse(saved) });
    } catch {}
    return DEFAULT_COUNTS;
  });

  const adjustCount = (role: keyof typeof counts, delta: number) => {
    setCounts(prev => {
      const min = DURATION_MIN[role] ?? 0;
      const next = { ...prev, [role]: Math.max(min, prev[role] + delta) };
      try { localStorage.setItem("mafia_last_room_settings", JSON.stringify(next)); } catch {}
      return next;
    });
  };

  // Feature: Role presets — populates the same editable count fields below
  // rather than creating a separate config path, so a preset is just a
  // starting point the host can still tweak.
  const applyPreset = (preset: RolePreset) => {
    const next = {
      mafia: preset.mafiaCount, detective: preset.detectiveCount, doctor: preset.doctorCount, civilian: preset.civilianCount,
      bodyguard: preset.bodyguardCount, vigilante: preset.vigilanteCount, mayor: preset.mayorCount, jester: preset.jesterCount,
      phaseDuration: preset.phaseDuration, mafiaDuration: preset.mafiaDuration, doctorDuration: preset.doctorDuration, detectiveDuration: preset.detectiveDuration,
      bodyguardDuration: preset.bodyguardDuration, vigilanteDuration: preset.vigilanteDuration,
      // Presets don't define a discussion duration yet (rolePresets.ts
      // predates this feature) — fall back to the preset's phaseDuration so
      // discussion still starts out sensible for whichever preset was picked.
      discussionDuration: (preset as any).discussionDuration ?? preset.phaseDuration,
    };
    setCounts(clampDurations(next));
    try { localStorage.setItem("mafia_last_room_settings", JSON.stringify(clampDurations(next))); } catch {}
  };

  const PRESET_META: Record<string, { icon: any; color: string }> = {
    classic: { icon: Sparkles, color: "text-blue-400" },
    chaos: { icon: Flame, color: "text-orange-400" },
    beginner: { icon: Smile, color: "text-emerald-400" },
  };

  // Feature: Bot personality — host-configurable at creation too, same
  // optional field the in-room Game Settings panel writes. Undefined means
  // "use current default bot behavior."
  const [botPersonality, setBotPersonality] = useState<"chill" | "aggressiveLiar" | "chaotic" | "sharp" | undefined>(() => {
    try {
      const saved = localStorage.getItem("mafia_last_room_settings");
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed.botPersonality) return parsed.botPersonality;
      }
    } catch {}
    return undefined;
  });
  const updateBotPersonality = (val: "chill" | "aggressiveLiar" | "chaotic" | "sharp" | undefined) => {
    setBotPersonality(val);
    try {
      const saved = localStorage.getItem("mafia_last_room_settings");
      const prev = saved ? JSON.parse(saved) : {};
      localStorage.setItem("mafia_last_room_settings", JSON.stringify({ ...prev, botPersonality: val }));
    } catch {}
  };

  const totalPlayers = counts.mafia + counts.detective + counts.doctor + counts.civilian
    + counts.bodyguard + counts.vigilante + counts.mayor + counts.jester;
  const specialRoleTotal = counts.mafia + counts.detective + counts.doctor
    + counts.bodyguard + counts.vigilante + counts.mayor + counts.jester;

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name || !joinCode) return;
    if (containsProfanity(name)) {
      toast({ title: t("home.inappropriateName"), description: t("home.inappropriateNameDescription"), variant: "destructive" });
      return;
    }
    try {
      const res = await joinRoom.mutateAsync({ name, avatar, code: joinCode, avatarConfig: config, asSpectator: joinAsSpectator, noSpoilers: joinNoSpoilers, supabaseUserId: user?.id } as any);
      // See the note in handleQuickMatch — a blocked localStorage on iOS
      // must not turn a successful join into a failure toast.
      try {
        localStorage.setItem(`mafia_session_${res.code}`, res.sessionId);
        localStorage.setItem(`mafia_player_${res.code}`, res.playerId.toString());
      } catch {}
      setLocation(`/room/${res.code}`);
    } catch (err: any) {
      toast({ title: t("home.failedToJoin"), description: err.message, variant: "destructive" });
    }
  };

  const handleCreate = async () => {
    if (!name?.trim()) {
      toast({ title: t("home.nameRequired"), description: t("home.nameRequiredDescription"), variant: "destructive" });
      return;
    }
    if (containsProfanity(name)) {
      toast({ title: t("home.inappropriateName"), description: t("home.inappropriateNameDescription"), variant: "destructive" });
      return;
    }
    if (counts.mafia < 1) {
      toast({ title: t("home.needMafia"), description: t("home.needMafiaDescription"), variant: "destructive" });
      return;
    }
    if (counts.civilian < 1) {
      toast({ title: t("home.needCivilian"), description: t("home.needCivilianDescription"), variant: "destructive" });
      return;
    }
    if (specialRoleTotal > 10) {
      toast({ title: t("home.tooManySpecialRoles"), description: t("home.tooManySpecialRolesDescription"), variant: "destructive" });
      return;
    }
    if (totalPlayers > 20) {
      toast({ title: t("home.tooManyPlayers"), description: t("home.tooManyPlayersDescription"), variant: "destructive" });
      return;
    }
    try {
      const res = await createRoom.mutateAsync({
        name: name.trim(), avatar, avatarConfig: config,
        settings: {
          mafiaCount: counts.mafia, detectiveCount: counts.detective,
          doctorCount: counts.doctor, civilianCount: counts.civilian,
          bodyguardCount: counts.bodyguard, vigilanteCount: counts.vigilante,
          mayorCount: counts.mayor, jesterCount: counts.jester,
          phaseDuration: counts.phaseDuration, discussionDuration: counts.discussionDuration, mafiaDuration: counts.mafiaDuration,
          doctorDuration: counts.doctorDuration, detectiveDuration: counts.detectiveDuration,
          bodyguardDuration: counts.bodyguardDuration, vigilanteDuration: counts.vigilanteDuration,
          roomName: roomName.trim() || undefined, showVoteResults, showRoleReveal, unlisted: !isPublicRoom,
          // Bug fix: this used to collapse every language except Spanish
          // down to "en" — a French/Portuguese/Chinese player's bots and
          // system messages (kill/vote reveals, etc.) always came out in
          // English no matter what language the rest of the UI was in.
          // Now forwards the real current i18n language; falls back to
          // "en" only for a language the server doesn't have content for.
          language: (["en", "es", "fr", "pt-BR", "zh-CN", "zh-TW"] as const).includes(i18n.language as any) ? i18n.language : "en",
          botPersonality,
        },
        supabaseUserId: user?.id,
      } as any);
      // See the note in handleQuickMatch — a blocked localStorage on iOS
      // must not turn a successful room creation into a failure toast.
      try {
        localStorage.setItem(`mafia_session_${res.code}`, res.sessionId);
        localStorage.setItem(`mafia_player_${res.code}`, res.playerId.toString());
      } catch {}
      setLocation(`/room/${res.code}`);
    } catch (err: any) {
      toast({ title: t("home.failedToCreate"), description: err?.message || t("home.somethingWentWrong"), variant: "destructive" });
    }
  };

  const ROLE_ROWS = [
    { key: 'mafia', label: t("home.roles.mafias"), icon: Skull, color: 'text-red-500', bg: 'bg-red-500/10' },
    { key: 'doctor', label: t("home.roles.doctors"), icon: Heart, color: 'text-emerald-500', bg: 'bg-emerald-500/10' },
    { key: 'detective', label: t("home.roles.detectives"), icon: Shield, color: 'text-blue-500', bg: 'bg-blue-500/10' },
    { key: 'civilian', label: t("home.roles.civilians"), icon: User, color: 'text-slate-400', bg: 'bg-slate-500/10' },
    { key: 'bodyguard', label: t("roleBadge.bodyguard"), icon: ShieldCheck, color: 'text-slate-300', bg: 'bg-slate-400/10' },
    { key: 'vigilante', label: t("roleBadge.vigilante"), icon: Crosshair, color: 'text-orange-400', bg: 'bg-orange-500/10' },
    { key: 'mayor', label: t("roleBadge.mayor"), icon: Landmark, color: 'text-purple-400', bg: 'bg-purple-500/10' },
    { key: 'jester', label: t("roleBadge.jester"), icon: Drama, color: 'text-pink-400', bg: 'bg-pink-500/10' },
    { key: 'phaseDuration', label: t("home.roles.votingTime"), icon: Timer, color: 'text-amber-500', bg: 'bg-amber-500/10' },
    { key: 'discussionDuration', label: t("home.roles.discussionTime", "Discussion Time"), icon: Timer, color: 'text-cyan-400', bg: 'bg-cyan-500/10' },
    { key: 'bodyguardDuration', label: t("room.bodyguardNightTime"), icon: ShieldCheck, color: 'text-slate-300', bg: 'bg-slate-400/10' },
    { key: 'mafiaDuration', label: t("home.roles.mafiaNightTime"), icon: Skull, color: 'text-red-400', bg: 'bg-red-400/10' },
    { key: 'vigilanteDuration', label: t("room.vigilanteNightTime"), icon: Crosshair, color: 'text-orange-400', bg: 'bg-orange-500/10' },
    { key: 'doctorDuration', label: t("home.roles.doctorNightTime"), icon: Heart, color: 'text-emerald-400', bg: 'bg-emerald-400/10' },
    { key: 'detectiveDuration', label: t("home.roles.detectiveNightTime"), icon: Shield, color: 'text-blue-400', bg: 'bg-blue-400/10' },
  ];

  return (
    <div className="min-h-dvh flex items-center justify-center p-3 sm:p-4 relative overflow-x-hidden">
      <div className="absolute inset-0 overflow-hidden pointer-events-none bg-background">
        <div className="absolute top-[-10%] left-[-10%] w-[50%] h-[50%] bg-blue-900/20 rounded-full blur-[120px]" />
        <div className="absolute bottom-[-10%] right-[-10%] w-[50%] h-[50%] bg-indigo-900/20 rounded-full blur-[120px]" />
        <div className="absolute inset-0 bg-[url('https://www.transparenttextures.com/patterns/carbon-fibre.png')] opacity-10" />
      </div>

      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        className="w-full max-w-md relative z-10"
      >
        <div className="text-center mb-10">
          <div className="flex justify-end mb-4">
            {isSignedIn ? (
              <Button onClick={async () => { await signOut(); setLocation("/"); }} size="sm" className="bg-red-600 hover:bg-red-700" data-testid="button-logout">{t("home.logout")}</Button>
            ) : (
              <Button onClick={() => setLocation("/login")} className="w-full sm:w-auto h-12 sm:h-9 px-6 sm:px-3 text-base sm:text-sm font-bold gap-2 bg-blue-600 hover:bg-blue-700 shadow-lg shadow-blue-600/30" data-testid="button-login"><LogIn className="w-5 h-5 sm:w-4 sm:h-4" />{t("home.loginSignup")}</Button>
            )}
          </div>
          <div className="inline-flex items-center justify-center p-4 bg-card border-2 border-border rounded-full shadow-xl mb-6 ring-4 ring-primary/10 relative group overflow-hidden">
            <div className="absolute inset-0 bg-gradient-to-tr from-blue-500/10 via-transparent to-transparent opacity-50" />
            <Search className="w-10 h-10 text-primary relative z-10" strokeWidth={2.5} />
          </div>
          <h1 className="text-4xl min-[400px]:text-5xl font-black text-transparent bg-clip-text bg-gradient-to-br from-foreground to-foreground/50 mb-2 drop-shadow-sm font-serif uppercase tracking-tighter">Mafia Verse</h1>
          <p className="text-muted-foreground font-medium uppercase tracking-[0.3em] text-[10px] opacity-80">{t("home.tagline")}</p>
        </div>

        <div className="space-y-6 mb-8">
          <Card className="glass-card border-none bg-card/80 backdrop-blur-xl ring-1 ring-border p-4 min-[420px]:p-6">
            <div className="flex flex-col items-center gap-6">
              <div className="flex items-start gap-4 min-[420px]:gap-8 w-full">
                <div className="relative group flex-shrink-0">
                  <div className={cn("w-24 h-24 min-[420px]:w-32 min-[420px]:h-32 rounded-full border-2 border-primary/20 flex items-center justify-center text-5xl min-[420px]:text-6xl shadow-2xl shadow-primary/10 relative overflow-hidden", config.bg)}>
                    <span className="relative z-10">{avatar}</span>
                    {config.accessory !== "None" && <span className="absolute top-4 text-3xl z-30">{config.accessory}</span>}
                    {config.clothing !== "None" && <span className="absolute bottom-4 text-3xl z-20 opacity-90">{config.clothing}</span>}
                  </div>
                  <div className="absolute -bottom-2 -right-2 bg-card border border-border p-1.5 rounded-full shadow-lg">
                    <Smile className="w-4 h-4 text-primary" />
                  </div>
                </div>

                <div className="flex-1 space-y-4">
                  <div className="space-y-1">
                    <Label className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide max-w-full break-words text-muted-foreground font-bold">{t("home.accessory")}</Label>
                    <div className="flex flex-wrap gap-1">
                      {ACCESSORIES.map(a => (
                        <button key={a} onClick={() => setConfig({ ...config, accessory: a })}
                          className={cn("w-8 h-8 rounded border flex items-center justify-center text-sm",
                            config.accessory === a ? "bg-primary border-primary text-primary-foreground" : "bg-muted/50 border-border hover:bg-muted")}>
                          {a === "None" ? "Ø" : a}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide max-w-full break-words text-muted-foreground font-bold">{t("home.clothing")}</Label>
                    <div className="flex flex-wrap gap-1">
                      {CLOTHING.map(c => (
                        <button key={c} onClick={() => setConfig({ ...config, clothing: c })}
                          className={cn("w-8 h-8 rounded border flex items-center justify-center text-sm",
                            config.clothing === c ? "bg-primary border-primary text-primary-foreground" : "bg-muted/50 border-border hover:bg-muted")}>
                          {c === "None" ? "Ø" : c}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide max-w-full break-words text-muted-foreground font-bold">{t("home.background")}</Label>
                    <div className="flex flex-wrap gap-1">
                      {BGS.map((bg, i) => (
                        <button key={bg} onClick={() => setConfig({ ...config, bg })}
                          aria-label={t("home.selectBackgroundColor", { color: t(`home.bgColorNames.${i}`) })}
                          className={cn("w-8 h-8 rounded-full border", bg,
                            config.bg === bg ? "ring-2 ring-primary ring-offset-2 ring-offset-background" : "border-border")} />
                      ))}
                    </div>
                  </div>
                </div>
              </div>

              <div className="w-full space-y-4">
                <div className="space-y-2">
                  <Label className="text-xs uppercase tracking-widest text-muted-foreground font-bold">{t("home.mafiaHandle")}</Label>
                  <Input
                    placeholder={t("home.chooseNamePlaceholder")}
                    value={name}
                    onChange={e => setName(e.target.value)}
                    className={cn("bg-muted/50 border-border h-12 text-center font-bold tracking-tight focus:ring-primary/50 text-lg text-foreground",
                      !name.trim() && "border-red-500/50 focus:border-red-500")}
                    maxLength={12}
                    data-testid="input-player-name"
                    autoComplete="off"
                  />
                </div>

                <div className="space-y-2">
                  <Label className="text-xs uppercase tracking-widest text-muted-foreground font-bold">{t("home.pickPersona")}</Label>
                  <div className="grid grid-cols-6 gap-2">
                    {AVATARS.map(a => (
                      <button key={a} onClick={() => setAvatar(a)}
                        className={cn("w-full h-10 rounded-lg flex items-center justify-center text-xl transition-transform border border-transparent",
                          avatar === a ? "bg-primary border-primary shadow-lg shadow-primary/20 scale-110 text-primary-foreground" : "bg-muted/50 hover:bg-muted")}>
                        {a}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Navigation Grid (4 columns; 3 full rows + Crew on its own row) */}
                <div className="pt-4 border-t border-white/5 flex flex-col gap-2 w-full">
                  {/* Row 1 */}
                  <div className="grid grid-cols-4 gap-2 w-full">
                    <button onClick={() => setLocation("/profile")}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center gap-1 hover:bg-muted cursor-pointer">
                      <Trophy className="w-4 h-4 text-yellow-500" />
                      <span className="text-2xl font-black font-mono">{stats.wins ?? 0}</span>
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide max-w-full break-words text-muted-foreground font-bold">{t("home.wins")}</span>
                    </button>
                    <button onClick={() => setLocation("/store")}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center gap-1 hover:bg-muted cursor-pointer">
                      <Coins className="w-4 h-4 text-purple-500" />
                      <span className="text-lg font-black font-mono">🛒</span>
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide max-w-full break-words text-muted-foreground font-bold">{t("home.store")}</span>
                    </button>
                    <button onClick={() => setLocation("/cosmetics")}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center gap-1 hover:bg-muted cursor-pointer">
                      <Sparkles className="w-4 h-4 text-yellow-400" />
                      <span className="text-lg font-black font-mono">✨</span>
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide max-w-full break-words text-muted-foreground font-bold">{t("home.shop")}</span>
                    </button>
                    <button onClick={() => setShowDailyRewards(true)}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center gap-1 hover:bg-muted cursor-pointer relative">
                      <Gift className="w-4 h-4 text-amber-500" />
                      <span className="text-lg font-black font-mono">🎁</span>
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide max-w-full break-words text-muted-foreground font-bold">{t("home.daily")}</span>
                      <span className="absolute -top-1 -right-1 w-3 h-3 bg-red-500 rounded-full animate-pulse" />
                    </button>
                  </div>
                  {/* Row 2 */}
                  <div className="grid grid-cols-4 gap-2 w-full">
                    <button onClick={() => setShowAdRewards(true)}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center gap-1 hover:bg-muted cursor-pointer">
                      <Tv className="w-4 h-4 text-blue-500" />
                      <span className="text-lg font-black font-mono">📺</span>
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide max-w-full break-words text-muted-foreground font-bold">{t("home.free")}</span>
                    </button>
                    <button onClick={() => setShowRating(true)}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center gap-1 hover:bg-muted cursor-pointer">
                      <Star className="w-4 h-4 text-yellow-500" />
                      <span className="text-lg font-black font-mono">⭐</span>
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide max-w-full break-words text-muted-foreground font-bold">{t("home.rate")}</span>
                    </button>
                    <button onClick={() => setShowReferral(true)}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center gap-1 hover:bg-muted cursor-pointer">
                      <Users className="w-4 h-4 text-emerald-500" />
                      <span className="text-lg font-black font-mono">👥</span>
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide max-w-full break-words text-muted-foreground font-bold">{t("home.refer")}</span>
                    </button>
                    <button onClick={() => setLocation("/settings")}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center gap-1 hover:bg-muted cursor-pointer">
                      <Settings className="w-4 h-4 text-gray-400" />
                      <span className="text-lg font-black font-mono">⚙️</span>
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide max-w-full break-words text-muted-foreground font-bold">{t("home.settings")}</span>
                    </button>
                  </div>
                  {/* Row 3 */}
                  <div className="grid grid-cols-4 gap-2 w-full">
                    <button onClick={() => setLocation("/leaderboard")}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center justify-center gap-1.5 hover:bg-muted cursor-pointer">
                      <Medal className="w-5 h-5 text-yellow-400 flex-shrink-0" />
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide text-muted-foreground font-bold text-center max-w-full break-words">{t("home.leaderboard")}</span>
                    </button>
                    <button onClick={() => setLocation("/friends")}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center justify-center gap-1.5 hover:bg-muted cursor-pointer"
                      data-testid="button-friends-nav">
                      <UserPlus className="w-5 h-5 text-pink-400 flex-shrink-0" />
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide text-muted-foreground font-bold text-center max-w-full break-words">{t("friends.title", "Friends")}</span>
                    </button>
                    <button onClick={() => setShowHowToPlay(true)}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center justify-center gap-1.5 hover:bg-muted cursor-pointer">
                      <BookOpen className="w-5 h-5 text-primary flex-shrink-0" />
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide text-muted-foreground font-bold text-center max-w-full break-words">{t("home.howToPlay")}</span>
                    </button>
                    <button onClick={() => isSignedIn ? setShowGameHistory(true) : setLocation("/login")}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center justify-center gap-1.5 hover:bg-muted cursor-pointer"
                      data-testid="button-game-history-nav">
                      <History className="w-5 h-5 text-indigo-400 flex-shrink-0" />
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide text-muted-foreground font-bold text-center max-w-full break-words">{t("history.title", "Game History")}</span>
                    </button>
                  </div>
                  {/* Row 4 */}
                  <div className="grid grid-cols-4 gap-2 w-full">
                    <button onClick={() => setLocation("/crew")}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center justify-center gap-1.5 hover:bg-muted cursor-pointer"
                      data-testid="button-crew-nav">
                      <Shield className="w-5 h-5 text-violet-400 flex-shrink-0" />
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide text-muted-foreground font-bold text-center max-w-full break-words">{t("crew.title", "Crew")}</span>
                    </button>
                    <button onClick={() => setLocation("/about")}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center justify-center gap-1.5 hover:bg-muted cursor-pointer"
                      data-testid="button-about-nav">
                      <Landmark className="w-5 h-5 text-cyan-400 flex-shrink-0" />
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide text-muted-foreground font-bold text-center max-w-full break-words">{t("home.aboutLink")}</span>
                    </button>
                    <button onClick={() => setLocation("/faq")}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center justify-center gap-1.5 hover:bg-muted cursor-pointer"
                      data-testid="button-faq-nav">
                      <MessageCircleQuestion className="w-5 h-5 text-orange-400 flex-shrink-0" />
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide text-muted-foreground font-bold text-center max-w-full break-words">{t("home.faqLink")}</span>
                    </button>
                    <button onClick={() => setLocation("/blueprint")}
                      className="p-2 sm:p-3 min-w-0 bg-muted/50 rounded-xl border border-border flex flex-col items-center justify-center gap-1.5 hover:bg-muted cursor-pointer"
                      data-testid="tile-blueprint-nav">
                      <FileCode2 className="w-5 h-5 text-emerald-400 flex-shrink-0" />
                      <span className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide text-muted-foreground font-bold text-center max-w-full break-words">{t("home.blueprintLink", "Blueprint")}</span>
                    </button>
                  </div>
                </div>

                <a
                  href="https://discord.gg/9fRxpUyjD4"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full flex items-center justify-center gap-2 py-3 px-4 bg-indigo-500/10 hover:bg-indigo-500/20 border border-indigo-500/30 rounded-xl cursor-pointer"
                >
                  <Users className="w-4 h-4 text-indigo-400" />
                  <span className="text-sm font-bold text-indigo-400">{t("home.joinDiscord")}</span>
                </a>

                {stats.achievements?.length > 0 && (
                  <div className="w-full space-y-2">
                    <Label className="text-[10px] leading-tight normal-case min-[480px]:uppercase tracking-tight min-[480px]:tracking-wide max-w-full break-words text-muted-foreground font-bold">{t("home.achievementsLabel")}</Label>
                    <div className="flex flex-wrap gap-2">
                      {stats.achievements.map((id: string) => {
                        const ach = ACHIEVEMENTS.find(a => a.id === id);
                        if (!ach) return null;
                        return (
                          <div key={id} className="group relative" data-achievement>
                            <button
                              type="button"
                              onClick={() => setOpenAchievementId(openAchievementId === id ? null : id)}
                              aria-label={t(`home.achievements.${ach.id}.name`)}
                              className="w-10 h-10 rounded-full bg-yellow-500/20 border border-yellow-500/50 flex items-center justify-center text-xl cursor-help hover:scale-110 transition-transform"
                            >
                              {ach.icon}
                            </button>
                            <div className={cn("absolute bottom-full left-1/2 -translate-x-1/2 mb-2 w-32 p-2 bg-popover border border-border rounded-lg text-[10px] transition-opacity pointer-events-none z-50", openAchievementId === id ? "opacity-100" : "opacity-0 group-hover:opacity-100")}>
                              <p className="font-bold text-yellow-500 uppercase">{t(`home.achievements.${ach.id}.name`)}</p>
                              <p className="text-muted-foreground">{t(`home.achievements.${ach.id}.description`)}</p>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </Card>
          <p className="sm:hidden text-center text-xs leading-relaxed text-muted-foreground px-4" data-testid="text-best-on-large-screen">
            {t("home.bestOnLargeScreen")}
          </p>
        </div>

        <RecentPlayers />

        <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
          <TabsList className="grid w-full grid-cols-2 mb-8 bg-muted/50 backdrop-blur border border-border p-1 h-14 rounded-full">
            <TabsTrigger value="join" className="rounded-full h-full data-[state=active]:bg-primary font-bold tracking-wide">{t("home.joinGameTab")}</TabsTrigger>
            <TabsTrigger value="create" className="rounded-full h-full data-[state=active]:bg-primary font-bold tracking-wide">{t("home.createRoomTab")}</TabsTrigger>
          </TabsList>

          <TabsContent value="join">
            <Card className="glass-card border-none bg-card/80 backdrop-blur-xl ring-1 ring-border">
              <CardContent className="pt-6">
                <form onSubmit={handleJoin} className="space-y-4">
                  <div className="space-y-2">
                    <Label className="text-xs uppercase tracking-wider text-muted-foreground">{t("home.roomCode")}</Label>
                    <Input
                      placeholder={t("home.roomCodePlaceholder")}
                      value={joinCode}
                      onChange={e => setJoinCode(e.target.value.toUpperCase())}
                      className="text-center uppercase text-2xl tracking-[0.5em] font-mono bg-muted/50 border-border h-14 focus:ring-primary/50 text-foreground"
                      maxLength={6}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => { if (!joinNoSpoilers) setJoinAsSpectator(v => !v); }}
                    disabled={joinNoSpoilers}
                    className={cn(
                      "w-full flex items-center gap-3 rounded-xl border px-4 py-3 text-left transition-colors",
                      joinAsSpectator ? "bg-primary/20 border-primary/40 text-primary" : "bg-muted/50 border-border text-muted-foreground hover:bg-muted",
                      joinNoSpoilers && "opacity-80 cursor-default"
                    )}
                    data-testid="checkbox-join-as-spectator"
                  >
                    <Tv className="w-4 h-4 shrink-0" />
                    <span className="text-sm font-bold">
                      {joinNoSpoilers ? t("home.joinAsSpectatorNoSpoilers", "Spectating (no-spoiler link — roles hidden)") : t("home.joinAsSpectator")}
                    </span>
                  </button>
                  <Button type="submit" className="w-full h-14 text-lg font-bold bg-primary hover:bg-primary/90 shadow-xl shadow-primary/20 rounded-xl"
                    disabled={joinRoom.isPending || !joinCode || !name} data-testid="button-join-room">
                    {joinRoom.isPending ? t("home.joining") : t("home.enterAbyss")}
                  </Button>
                </form>

                {/* Feature: public room browser + Quick Match */}
                <div className="mt-6 pt-6 border-t border-border space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-black uppercase tracking-widest text-muted-foreground">{t("home.findAGame", "Find a Game")}</h3>
                    <Button size="sm" onClick={handleQuickMatch} disabled={quickMatching || !name} className="gap-2" data-testid="button-quick-match">
                      <Sparkles className="w-4 h-4" />
                      {quickMatching ? t("home.matching", "Matching...") : t("home.quickMatch", "Quick Match")}
                    </Button>
                  </div>
                  <div className="space-y-2" data-testid="quick-match-filters">
                    <div className="space-y-1">
                      <span className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">{t("home.filters.typeLabel", "Room type")}</span>
                      <div className="grid grid-cols-3 gap-2">
                        {([
                          { id: "any", label: t("home.filters.typeAny", "Any") },
                          { id: "real", label: t("home.filters.typeReal", "Play") },
                          { id: "spectate", label: t("home.filters.typeSpectate", "Spectate") },
                        ] as Array<{ id: RoomTypeFilter; label: string }>).map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            aria-pressed={roomTypeFilter === opt.id}
                            onClick={() => setRoomTypeFilter(opt.id)}
                            className={cn(
                              "px-2 py-2 rounded-lg border text-xs font-bold transition-colors",
                              roomTypeFilter === opt.id ? "bg-primary/20 border-primary/40 text-primary" : "bg-muted/50 border-border text-muted-foreground hover:bg-muted"
                            )}
                            data-testid={`button-filter-type-${opt.id}`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <span className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">{t("home.filters.rolesLabel", "Optional roles")}</span>
                      <p className="text-[11px] text-muted-foreground" data-testid="text-filter-always-included">{t("home.filters.alwaysIncluded", "Every room always has a Mafia and a Civilian, so you only pick the extra roles.")}</p>
                      <div className="flex flex-wrap gap-2">
                        {FILTER_ROLES.map((role) => (
                          <button
                            key={role}
                            type="button"
                            aria-pressed={roleFilters.includes(role)}
                            onClick={() => toggleRoleFilter(role)}
                            className={cn(
                              "px-3 py-1.5 rounded-full border text-xs font-bold transition-colors",
                              roleFilters.includes(role) ? "bg-primary/20 border-primary/40 text-primary" : "bg-muted/50 border-border text-muted-foreground hover:bg-muted"
                            )}
                            data-testid={`button-filter-role-${role}`}
                          >
                            {t(`handbook.roles.${role}.title`)}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[11px] text-muted-foreground">{t("home.filters.hint", "Shows rooms that include every role you pick.")}</p>
                      {filtersActive && (
                        <button
                          type="button"
                          onClick={clearFilters}
                          className="text-[11px] font-bold text-primary hover:underline flex-shrink-0"
                          data-testid="button-filter-clear"
                        >
                          {t("home.filters.clear", "Clear filters")}
                        </button>
                      )}
                    </div>
                  </div>
                  {/* Fixed-height results box: switching filters swaps a long room list for a
                      short "sorry" panel (or back). Without a stable height the whole page
                      shrinks/grows each time and the scroll position jumps (the "shaking").
                      The list scrolls inside the box instead. */}
                  <div className="h-80 overflow-y-auto overscroll-contain pr-1" data-testid="quick-match-results">
                  {loadingPublicRooms ? (
                    <p className="text-sm text-muted-foreground">{t("common.loading", "Loading...")}</p>
                  ) : filtersActive && matchingRooms.length === 0 ? (
                    <div className="rounded-xl border border-border bg-muted/50 p-3 space-y-3" data-testid="quick-match-no-results">
                      <p className="text-sm font-bold text-foreground">{t("home.filters.noMatch", "Sorry, no games have that.")}</p>
                      {closestRoom ? (
                        <div className="space-y-2">
                          <p className="text-xs text-muted-foreground">{t("home.filters.suggestionIntro", "Here's the closest room we have:")}</p>
                          <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background/40 p-3" data-testid="quick-match-suggestion">
                            <div className="min-w-0">
                              <div className="text-sm font-bold text-foreground truncate">{closestRoom.room.roomName || closestRoom.room.code}</div>
                              <div className="text-xs text-muted-foreground">
                                {closestRoom.room.status === "lobby" ? t("home.inLobby", "In lobby") : t("home.spectateOnly", "Spectate Only")}
                                {" · "}{closestRoom.room.playerCount}/{closestRoom.room.maxPlayers}
                              </div>
                              {closestRoom.room.roles && (
                                <div className="text-xs text-muted-foreground mt-0.5">
                                  {ROOM_ROLE_ORDER.filter((role) => closestRoom.room.roles![role] > 0)
                                    .map((role) => `${t(`handbook.roles.${role}.title`)} ×${closestRoom.room.roles![role]}`)
                                    .join(t("home.filters.listSeparator", ", "))}
                                </div>
                              )}
                              {closestRoom.missing.length > 0 && (
                                <div className="text-xs text-muted-foreground/80 mt-0.5">
                                  {t("home.filters.suggestionMissing", {
                                    roles: closestRoom.missing.map((role) => t(`handbook.roles.${role}.title`)).join(t("home.filters.listSeparator", ", ")),
                                    defaultValue: "Doesn't include: {{roles}}",
                                  })}
                                </div>
                              )}
                            </div>
                            <Button size="sm" variant="outline" onClick={() => handleJoinPublicRoom(closestRoom.room.code, closestRoom.room.status !== "lobby")} disabled={!name} data-testid="button-join-suggested-room">
                              {closestRoom.room.status === "lobby" ? t("home.join", "Join") : t("home.watch", "Watch")}
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <p className="text-xs text-muted-foreground">{t("home.filters.noRoomsOfType", "No rooms of that type are open right now.")}</p>
                      )}
                    </div>
                  ) : publicRooms.length === 0 ? (
                    <p className="text-sm text-muted-foreground italic">{t("home.noOpenRooms", "No open public rooms right now — try Quick Match to start one.")}</p>
                  ) : (
                    <div className="space-y-2">
                      {matchingRooms.map((r) => {
                        const roles = r.roles;
                        const roleOrder: Array<keyof NonNullable<typeof roles>> = ["mafia", "detective", "doctor", "bodyguard", "vigilante", "mayor", "jester", "civilian"];
                        return (
                          <div key={r.code} className="flex items-center justify-between bg-muted/50 rounded-xl p-3">
                            <div className="min-w-0">
                              <div className="text-sm font-bold text-foreground truncate">{r.roomName || r.code}</div>
                              <div className="text-xs text-muted-foreground">
                                {r.status === "lobby" ? t("home.inLobby", "In lobby") : t("home.spectateOnly", "Spectate Only")}
                                {" · "}{r.playerCount}/{r.maxPlayers}
                              </div>
                              {r.status === "lobby" && roles && (
                                <div className="group relative inline-block mt-0.5">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setOpenRoleTooltipCode((prev) => (prev === r.code ? null : r.code));
                                    }}
                                    className="text-xs text-muted-foreground/80 underline decoration-dotted underline-offset-2 cursor-help text-left"
                                  >
                                    {t("home.viewRoleMix", "Role mix")}
                                  </button>
                                  <div
                                    className={cn(
                                      "absolute z-50 left-0 top-full mt-1 w-56 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-2 text-xs space-y-1.5",
                                      openRoleTooltipCode === r.code ? "block" : "hidden group-hover:block"
                                    )}
                                  >
                                    <div className="flex items-center justify-between">
                                      <span className="font-bold uppercase tracking-wide text-[10px] text-muted-foreground">
                                        {t("home.roomRolesTooltipTitle", "Roles in this room")}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setOpenRoleTooltipCode(null);
                                        }}
                                        className="md:hidden text-muted-foreground hover:text-foreground -mr-1 -mt-1 p-1"
                                        aria-label={t("common.close", "Close")}
                                      >
                                        <X className="w-3 h-3" />
                                      </button>
                                    </div>
                                    <ul className="space-y-0.5">
                                      {roleOrder.filter((role) => roles[role] > 0).map((role) => (
                                        <li key={role} className="flex justify-between gap-2">
                                          <span>{t(`handbook.roles.${role}.title`)}</span>
                                          <span className="text-muted-foreground">×{roles[role]}</span>
                                        </li>
                                      ))}
                                    </ul>
                                    {/* No one — including players already in the lobby — has an
                                        actual role yet. The server shuffles every active player's
                                        role at random the moment the game starts, so this is just
                                        the room's configured mix, not a preview of taken/open seats. */}
                                    <div className="pt-1 border-t border-border text-muted-foreground">
                                      {t("home.rolesAssignedRandomly", "Assigned randomly to everyone when the game starts.")}
                                    </div>
                                  </div>
                                </div>
                              )}
                            </div>
                            <Button size="sm" variant="outline" onClick={() => handleJoinPublicRoom(r.code, r.status !== "lobby")} disabled={!name} data-testid={`button-join-public-${r.code}`}>
                              {r.status === "lobby" ? t("home.join", "Join") : t("home.watch", "Watch")}
                            </Button>
                          </div>
                        );
                      })}
                    </div>

                  )}
                  </div>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="create">
            <Card className="glass-card border-none bg-card/80 backdrop-blur-xl ring-1 ring-border">
              <CardContent className="pt-6 space-y-6">
                <div className="space-y-2">
                  <Label className="text-xs uppercase tracking-wider text-muted-foreground">{t("home.roomNameOptional")}</Label>
                  <Input placeholder={t("home.roomNamePlaceholder")} value={roomName}
                    onChange={e => setRoomName(e.target.value)}
                    className="bg-muted/50 border-border h-11 focus:ring-primary/50 text-foreground" maxLength={32} />
                </div>
                <div className="space-y-2">
                  <Label className="text-xs uppercase tracking-wider text-muted-foreground">{t("home.presets.label")}</Label>
                  <div className="grid grid-cols-3 gap-2">
                    {ROLE_PRESETS.map((preset) => {
                      const meta = PRESET_META[preset.id];
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => applyPreset(preset)}
                          className="flex flex-col items-center gap-1.5 p-3 rounded-xl bg-muted/50 border border-border hover:border-primary/50 hover:bg-muted transition-colors"
                          data-testid={`button-preset-${preset.id}`}
                        >
                          <meta.icon className={`w-4 h-4 ${meta.color}`} />
                          <span className="text-[10px] font-bold uppercase tracking-wider text-foreground">{t(`home.presets.${preset.id}`)}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-3">
                  {ROLE_ROWS.map((role) => (
                    <div key={role.key} className="flex items-center justify-between p-4 rounded-xl bg-muted/50 border border-border hover:border-border/80 transition-colors">
                      <div className="flex items-center gap-4">
                        <div className={`p-2 rounded-lg ${role.bg}`}>
                          <role.icon className={`w-5 h-5 ${role.color}`} />
                        </div>
                        <span className="font-semibold tracking-tight text-foreground">{role.label}</span>
                      </div>
                      <div className="flex items-center gap-1 bg-muted p-1 rounded-lg">
                        <Button size="icon" variant="ghost" className="h-8 w-8 hover:bg-muted-foreground/10 rounded-md"
                          onClick={() => adjustCount(role.key as any, -1)}>
                          <Minus className="w-4 h-4" />
                        </Button>
                        <span className="w-8 text-center font-mono font-bold text-lg text-foreground">{counts[role.key as keyof typeof counts]}</span>
                        <Button size="icon" variant="ghost" className="h-8 w-8 hover:bg-muted-foreground/10 rounded-md"
                          onClick={() => adjustCount(role.key as any, 1)}>
                          <Plus className="w-4 h-4" />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="pt-4 border-t border-border space-y-3">
                  <div className="flex justify-between items-center px-2">
                    <div className="flex flex-col">
                      <span className="text-muted-foreground text-xs uppercase tracking-widest font-bold">{t("home.totalPlayers")}</span>
                      <span className="text-xs text-muted-foreground/60 italic">{t("home.minPlayers")}</span>
                      <span className={cn("text-xs italic", totalPlayers > 20 ? "text-destructive font-bold" : "text-muted-foreground/60")}>{t("home.maxPlayersHint")}</span>
                      <span className="text-xs text-muted-foreground/60 italic">{t("home.maxBotsHint", "Up to 5 bots will fill empty seats — the rest need to be real players.")}</span>
                    </div>
                    <span className={cn("text-3xl font-black font-mono tracking-tighter", totalPlayers > 20 && "text-destructive")}>{totalPlayers}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-2 px-2">
                    <button onClick={() => setShowVoteResults(!showVoteResults)}
                      className={cn("text-xs px-3 py-2 rounded-lg border font-bold uppercase tracking-wider transition-opacity",
                        showVoteResults ? "bg-primary/20 border-primary/40 text-primary" : "bg-muted/50 border-border text-muted-foreground hover:bg-muted")}>
                      {showVoteResults ? `✓ ${t("home.voteResults")}` : t("home.voteResults")}
                    </button>
                    <button onClick={() => setShowRoleReveal(!showRoleReveal)}
                      className={cn("text-xs px-3 py-2 rounded-lg border font-bold uppercase tracking-wider transition-opacity",
                        showRoleReveal ? "bg-primary/20 border-primary/40 text-primary" : "bg-muted/50 border-border text-muted-foreground hover:bg-muted")}>
                      {showRoleReveal ? `✓ ${t("home.roleReveal")}` : t("home.roleReveal")}
                    </button>
                  </div>
                  <p className="text-[10px] text-muted-foreground/70 px-2 leading-relaxed">
                    {t("home.voteAnonymityExplainer")}
                  </p>
                  <p className="text-[10px] text-muted-foreground/70 px-2 leading-relaxed">
                    {t("home.roleRevealExplainer")}
                  </p>
                  <div className="px-2 space-y-2 pt-1">
                    <span className="text-xs uppercase tracking-wider text-muted-foreground">{t("home.botPersonality.label")}</span>
                    <div className="grid grid-cols-2 min-[420px]:grid-cols-4 gap-1.5">
                      <button
                        type="button"
                        onClick={() => updateBotPersonality(undefined)}
                        className={cn("text-[9px] font-bold uppercase tracking-wider px-2 py-2 rounded-lg border transition-all",
                          !botPersonality ? "bg-primary/20 border-primary/40 text-primary" : "bg-muted/50 border-border text-muted-foreground hover:bg-muted")}
                        data-testid="button-create-bot-personality-default"
                      >
                        {t("home.botPersonality.default")}
                      </button>
                      {(["chill", "aggressiveLiar", "chaotic", "sharp"] as const).map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => updateBotPersonality(p)}
                          className={cn("text-[9px] font-bold uppercase tracking-wider px-2 py-2 rounded-lg border transition-all",
                            botPersonality === p ? "bg-primary/20 border-primary/40 text-primary" : "bg-muted/50 border-border text-muted-foreground hover:bg-muted")}
                          data-testid={`button-create-bot-personality-${p}`}
                        >
                          {t(`home.botPersonality.${p}`)}
                        </button>
                      ))}
                    </div>
                    <p className="text-[10px] text-muted-foreground/70 leading-relaxed">
                      {t(`home.botPersonality.${botPersonality || "default"}Description`)}
                    </p>
                  </div>
                </div>

                <div className="space-y-2">
                  <Label className="text-xs uppercase tracking-wider text-muted-foreground">{t("home.roomVisibility", "Room Visibility")}</Label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setIsPublicRoom(true)}
                      className={cn("text-xs font-bold uppercase tracking-wider px-3 py-3 rounded-lg border transition-all",
                        isPublicRoom ? "bg-primary/20 border-primary/40 text-primary" : "bg-muted/50 border-border text-muted-foreground hover:bg-muted")}
                      data-testid="button-create-public"
                    >
                      {t("home.publicRoom", "Public")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsPublicRoom(false)}
                      className={cn("text-xs font-bold uppercase tracking-wider px-3 py-3 rounded-lg border transition-all",
                        !isPublicRoom ? "bg-primary/20 border-primary/40 text-primary" : "bg-muted/50 border-border text-muted-foreground hover:bg-muted")}
                      data-testid="button-create-private"
                    >
                      {t("home.privateRoom", "Private")}
                    </button>
                  </div>
                  <p className="text-[10px] text-muted-foreground/70 leading-relaxed">
                    {isPublicRoom
                      ? t("home.publicRoomDescription", "Shows up in Quick Match and Find a Game so anyone can join.")
                      : t("home.privateRoomDescription", "Hidden from Quick Match. Only people with the room code can join.")}
                  </p>
                </div>

                <Button onClick={handleCreate} className="w-full h-14 text-lg font-bold bg-primary hover:bg-primary/90 shadow-xl shadow-primary/20 rounded-xl"
                  disabled={createRoom.isPending || totalPlayers < 6 || totalPlayers > 20 || specialRoleTotal > 10 || counts.mafia < 1 || counts.civilian < 1 || !name} data-testid="button-create-room">
                  {createRoom.isPending ? t("home.preparing") : t("home.createRoomButton")}
                </Button>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </motion.div>

      <AnimatePresence>
        {showDailyRewards && <DailyRewards onClose={() => setShowDailyRewards(false)} />}
        {showAdRewards && <AdRewards onClose={() => setShowAdRewards(false)} />}
        {showRating && <RatingSystem onClose={() => setShowRating(false)} />}
        {showReferral && <ReferralModal onClose={() => setShowReferral(false)} />}
        {showGameHistory && <GameHistoryPanel onClose={() => setShowGameHistory(false)} />}
        {showHowToPlay && <HowToPlay onClose={closeHowToPlay} />}
      </AnimatePresence>
    </div>
  );
}
