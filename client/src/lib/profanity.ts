const PROFANITY_LIST = [
  "fuck", "shit", "bitch", "asshole", "damn", "cunt", "dick", "cock", "pussy",
  "nigger", "nigga", "fag", "faggot", "retard", "whore", "slut", "cum", "twat",
  "bastard", "bollocks", "wanker", "dildo", "clit", "nazi", "hitler", "kike",
  "chink", "gook", "spic", "wetback", "tranny", "kunt", "dyke", "coon",
  "jigaboo", "porchmonkey", "raghead", "sandnigger", "towelhead", "beaner",
  "cholo", "honky", "cracker", "redskin", "squaw", "paki", "pikey", "gypsy",
  "penis", "vagina", "boobs", "tits", "nipple", "porn", "xxx", "sex", "anal",
  "rape", "molest", "pedo", "incest", "bestiality", "necrophilia", "zoophilia",
  "piss", "urine", "feces", "diarrhea", "vomit", "puke", "snot", "phlegm",
  "kill yourself", "kms", "kys", "suicide", "hang yourself", "death threat",
  "terrorist", "bomb", "shooting", "massacre", "genocide", "holocaust", "lynch",
  "swastika", "heil", "white power", "white supremacy", "kkk", "klan",
  "blowjob", "handjob", "rimjob", "titjob", "creampie", "bukkake", "milf", "gilf",
  "lolita", "jailbait", "child porn", "cp", "csam", "snuff", "gore", "beheading",
  "fuckwad", "fucktard", "fuckface", "fuckboy", "fuckhead", "dickhead", "dickwad",
  "shithead", "shitface", "shitstain", "cumslut", "cocksucker", "motherfucker",
  "asswipe", "asshat", "assclown", "buttface", "butthole", "butt plug", "ass", "douche",
  "douchebag", "scumbag", "jackass", "dumbass", "smartass", "lazyass", "hardass",
  "piss off", "pissed", "wank", "wanking", "spank", "spanking", "orgasm", "masturbate",
  "masturbation", "jerk off", "jizz", "splooge", "sperm", "semen", "erection",
  "hardon", "boner", "stiffy", "chode", "taint", "gooch", "fart", "queef",
  "shart", "poop", "crap", "turd", "douche", "moron", "idiot", "stupid", "dumb",
  "retarded", "autistic", "schizo", "bipolar", "psycho", "maniac", "lunatic",
  "crazy", "insane", "cripple", "gimp", "spastic", "spaz", "deaf mute",
  "blind as a bat", "dumb as a rock", "special needs", "short bus", "window licker",
  "pillow biter", "carpet muncher", "rug muncher", "tuna taco", "beef curtains",
  "meat curtains", "roast beef", "axe wound", "bearded clam", "fish taco",
  "pink taco", "beaver", "muff", "cooter", "hooha", "vajayjay", "punani",
  "minge", "fanny", "knob", "prick", "wang", "dong", "schlong", "pecker",
  "weiner", "weenie", "willy", "johnson", "manhood", 
  "balls", "nuts", "sack", "scrotum", "testicles", "nutsack", "taint", "perineum",
  "gooch", "grundle", "chode", "taint", "asscrack", "buttcrack", "camel toe",
  "moose knuckle", "muffin top", "fupa", "cankles", "man boobs", "moobs",
  "bitchtits", "backne", "bacne", "zit", "pimple", "pustule", "cyst", "boil",
  "abscess", "lesion", "wart", "herpes", "hpv", "hiv", "aids", "std", "sti",
  "gonorrhea", "chlamydia", "syphilis", "crabs", "lice", "scabies", "ringworm",
  "jock itch", "athletes foot", "yeast infection", "uti", "hemorrhoid", "hemroids",
  "tmi", "nsfw", "nsfl", "rule34", "rule 34", "e621", "gelbooru", "danbooru",
  "yande.re", "konachan", "sankaku", "pixiv", "deviantart", "furaffinity",
  "inkbunny", "sofurry", "weasyl", "e-hentai", "exhentai", "nhentai", "hanime",
  "xvideos", "pornhub", "xhamster", "redtube", "youporn", "tube8", "spankbang",
  "chaturbate", "onlyfans", "manyvids", "clips4sale", "fancentro", "justforfans",
  "fansly", "fanvue", "ifans", "swiipe", "admireme", " AVN", "myfreecams",
  "livejasmin", "streamate", "imlive", "camsoda", "bongacams", "stripchat",
  "flirt4free", "jerkmate", "camonster", "slutroulette", "chatrandom", "omegle",
  "chatroulette", "tinychat", "faceflow", "chatspin", "shagle", "chatki",
  "emeraldchat", "chatous", "azarlive", "livu", "tumile", 
  "liveme", "17live", "streamkar", "nonolive", 
  "periscope", "meerkat", "younow", "live.ly", "livestream", "ustream",
  "twitch", "dlive", "theta.tv", "theta tv",
];

// Leetspeak / symbol substitutions. Digits and $ @ are always treated as
// letters; the punctuation marks below only count when they sit BETWEEN two
// letters or digits (e.g. "sh!t"), so ordinary sentence punctuation such as
// "wow!" or "really?" is never turned into a letter.
const ALWAYS_LEET: Record<string, string> = {
  "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "6": "g", "7": "t", "8": "b", "$": "s", "@": "a",
};
const INNER_LEET: Record<string, string> = { "!": "i", "+": "t", "#": "h", "%": "x", "?": "q" };

// Endings that still count as the same word ("fucking", "bitches", "shitty").
const SUFFIXES = "(?:s|es|ed|er|ers|ing|y|ty)?";

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Turns text into a list of lowercase word tokens: leetspeak undone,
// everything that isn't a letter or digit treated as a word break, and runs
// of single characters ("f u c k", "f.u.c.k") joined back into one word so
// letter-spacing can't dodge the filter.
function tokenize(text: string): string[] {
  const chars = Array.from(text.toLowerCase());
  const isAlnum = (c: string | undefined) => !!c && /[a-z0-9]/.test(c);
  let mapped = "";
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (ALWAYS_LEET[c]) mapped += ALWAYS_LEET[c];
    else if (INNER_LEET[c] && isAlnum(chars[i - 1]) && isAlnum(chars[i + 1])) mapped += INNER_LEET[c];
    else mapped += c;
  }
  const raw = mapped.split(/[^a-z0-9]+/).filter(Boolean);
  const tokens: string[] = [];
  let run = "";
  for (const tok of raw) {
    if (tok.length === 1) {
      run += tok;
    } else {
      if (run) { tokens.push(run); run = ""; }
      tokens.push(tok);
    }
  }
  if (run) tokens.push(run);
  return tokens;
}

// Pre-built once: each entry becomes a whole-word (or whole-phrase) pattern
// matched against the space-padded token string. Matching whole words is what
// stops innocent words that merely CONTAIN a listed fragment from being
// blocked ("suspicious" contains "spic", "class" contains "ass", "assassin"
// contains "ass", "diet" contains "die", and so on).
const MATCHERS: RegExp[] = Array.from(new Set(PROFANITY_LIST))
  .map((bad) => tokenize(bad).join(" "))
  .filter(Boolean)
  .map((phrase) => new RegExp(` ${escapeRegex(phrase)}${SUFFIXES} `));

export function containsProfanity(text: string): boolean {
  if (!text) return false;
  const padded = ` ${tokenize(text).join(" ")} `;
  return MATCHERS.some((re) => re.test(padded));
}

export function filterProfanity(text: string): string {
  if (!text) return text;
  let result = text;
  for (const bad of PROFANITY_LIST) {
    const word = bad.trim();
    if (!word) continue;
    const regex = new RegExp(`\\b${escapeRegex(word)}\\b`, "gi");
    result = result.replace(regex, "*".repeat(word.length));
  }
  return result;
}
