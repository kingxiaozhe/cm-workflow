// Bounded, redacted tail of a reviewer CLI's stderr, kept only so a person can
// tell why the process failed (model, login or gateway, arguments). It is
// diagnostic data: never a verdict, a receipt or a reason to redispatch, and it
// is never copied into reason text or notifications.
// Redaction runs on the whole captured window before the final cut, so a secret
// can not survive by straddling the cut.
export const REVIEW_STDERR_TAIL_CHARS=600;
const WINDOW_BYTES=8192;
const MASK='[已隐去]';
// Letters only, yet switching case over and over: a random token, not a word or an error name.
const caseChanges=run=>{let count=0;for(let i=1;i<run.length;i++)if(/[a-z]/.test(run[i-1])!==/[a-z]/.test(run[i]))count++;return count;};
// What is masked, by class (the test table in scripts/cm-review-start-failure.test.mjs
// has one row per class):
//  1. PEM private key blocks;  2. Cookie / Set-Cookie header lines;
//  3. Authorization / Proxy-Authorization header lines, any scheme;
//  4. URL credentials (user:pass@), URL query strings, long URL paths;
//  5. Bearer / Basic values outside a header;
//  6. any name containing key, token, secret, password, passphrase, pwd, cookie,
//     credential, auth, bearer, session or signature, followed by : or = (headers such
//     as x-api-key, environment variables such as ANTHROPIC_API_KEY=, JSON fields);
//  7. the same names followed by a space-separated value, and command-line flags;
//  8. known key prefixes (sk-, JWT eyJ, GitHub, Slack, AWS, Google, Stripe, GitLab, ...);
//  9. mail addresses;  10. long or high-entropy unbroken runs.
// Order matters. Rules that take a whole block or the rest of a line come first: a
// later rule that masks one long value inside them must not let the remainder through
// (review 2026-12-14: a long cookie value used to hide the cookies after it).
// A sensitive name, a separator, and its value (one word or one quoted string).
const NAMED_VALUE=/([A-Za-z0-9_.-]*(?:key|token|secret|passw(?:or)?d|passphrase|pwd|cookie|credential|auth|bearer|session|signature)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*)(?:"[^"\r\n]*"?|'[^'\r\n]*'?|[^\s"',;]+)/gi;
// An error name keeps what follows it, but a name inside that value is still masked
// ("KeyError: token=...").
function maskNamedValue(match,name,separator){
  if(!/(?:error|exception)$/i.test(name))return `${name}${separator}${MASK}`;
  return name+separator+match.slice(name.length+separator.length).replace(new RegExp(NAMED_VALUE.source,NAMED_VALUE.flags),maskNamedValue);
}
const RULES=[
  // A private key block, to its END line or the end of the text.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,MASK],
  // Cookie headers carry several values: drop the rest of the line. The separator is
  // dropped too, so the masked header is never read as a header again.
  [/\b((?:set-)?cookies?)\b["']?\s*[:=][^\r\n]*/gi,`$1 ${MASK}`],
  // Authorization headers likewise: whatever the scheme (Bearer, Token, Digest, AWS4...),
  // the credential may be several words long.
  [/\b((?:proxy-)?authorization)\b["']?\s*[:=][^\r\n]*/gi,`$1 ${MASK}`],
  // Credentials inside a URL, query strings (they often carry keys), and long paths
  // (the host stays readable).
  [/(:\/\/)[^\s/@]+@/g,`$1${MASK}@`],
  [/(https?:\/\/[^\s?"'<>]+)\?[^\s"'<>]*/gi,`$1?${MASK}`],
  [/(https?:\/\/[^\s/?"'<>]{1,63})\/[^\s?"'<>]{48,}/gi,`$1/${MASK}`],
  // Any other very long unbroken run. Nothing readable is that long, and it bounds the
  // work of the name rules below ("keykeykey..." of a few KiB made their prefix match
  // backtrack for seconds).
  [/[A-Za-z0-9_.%+/=-]{64,}/g,MASK],
  // A Bearer/Basic credential outside a header line.
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi,`$1 ${MASK}`],
  // Any name that mentions a key, token, secret, password, cookie or credential
  // (ANTHROPIC_API_KEY=, x-api-key:, auth_token=, Bearer:...), with its whole value,
  // quoted or not. Over-masking a harmless value is accepted. Only an error name is left
  // alone ("AuthenticationError: 401 Unauthorized" keeps its status code): it is followed
  // by a message, and the other rules still apply to that message.
  [NAMED_VALUE,maskNamedValue],
  // The same names followed by a value without a separator: "password is hunter2",
  // "token abcd1234". A bare word after key/token is kept unless it carries a digit.
  [/\b(passw(?:or)?d|passphrase|pwd|secret)\b(\s+(?:is|was|of)\s*[:=]?\s*|\s+)(?!\[已隐去\])(?:"[^"\r\n]*"?|'[^'\r\n]*'?|[^\s"',;]+)/gi,`$1$2${MASK}`],
  [/\b([A-Za-z0-9_.-]*(?:key|token|credential|bearer)[A-Za-z0-9_.-]*)(\s+(?:is|was|of)\s*[:=]?\s*|\s+)(?=[^\s"',;]*[0-9])[^\s"',;]{6,}/gi,`$1$2${MASK}`],
  // A command-line flag of such a name takes the next word, digit or not (--api-key abcdef).
  [/(^|\s)(--?[A-Za-z0-9-]*(?:key|token|secret|passw(?:or)?d|pwd|credential|auth)[A-Za-z0-9-]*\s+)(?!-)(?:"[^"\r\n]*"?|'[^'\r\n]*'?|[^\s"',;]+)/gim,`$1$2${MASK}`],
  // Well-known key shapes.
  [/\bsk-[A-Za-z0-9_-]{6,}/g,MASK],
  [/\b(?:[spr]k_(?:live|test)_|AIza|glpat-|hf_|npm_|pypi-)[A-Za-z0-9_-]{8,}/g,MASK],
  [/\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+){0,2}/g,MASK],
  [/\b(?:gh[pousr]_|github_pat_|xox[abposr]-|AKIA|ASIA)[A-Za-z0-9_-]{8,}/g,MASK],
  // Mail addresses.
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,MASK],
  // Long opaque blobs (base64, hex digests, long paths), then any unbroken run that
  // mixes letters with digits or keeps switching case: a model name such as
  // claude-sonnet-5-5 and an error name such as AuthenticationError stay readable.
  [/[A-Za-z0-9+/=_-]{32,}/g,MASK],
  [/[A-Za-z0-9]{16,}/g,run=>/[A-Za-z]/.test(run)&&/[0-9]/.test(run)||caseChanges(run)>=6?MASK:run],
];
const redactOnce=value=>RULES.reduce((text,[pattern,replacement])=>text.replace(pattern,replacement),value);
// Stable under repetition: a value this returns is returned unchanged again.
export function redactDiagnosticText(text){
  let value=String(text);
  for(let pass=0;pass<4;pass++){const next=redactOnce(value);if(next===value)return value;value=next;}
  return MASK;
}
// Collects the last WINDOW_BYTES of stderr. finish() returns the redacted tail
// (at most REVIEW_STDERR_TAIL_CHARS characters, one line) or null when empty.
export function createStderrTail(){
  let chunks=[],size=0,dropped=false;
  return Object.freeze({
    push(chunk){
      const data=Buffer.isBuffer(chunk)?chunk:Buffer.from(String(chunk),'utf8');
      chunks.push(data);size+=data.length;
      while(size-chunks[0].length>=WINDOW_BYTES){size-=chunks[0].length;chunks.shift();dropped=true;}
    },
    finish(){
      let raw=Buffer.concat(chunks);chunks=[];size=0;
      if(raw.length>WINDOW_BYTES){raw=raw.subarray(raw.length-WINDOW_BYTES);dropped=true;}
      let text=raw.toString('utf8');
      if(dropped){
        // The window may begin inside a token or a header line: drop the first, partial
        // line (or, in one unbroken line, everything up to the first space).
        const line=text.search(/[\r\n]/),cut=line>=0?line:text.search(/\s/);
        if(cut<0)return null;
        text=text.slice(cut);
      }
      // Redact with the line breaks still in place, flatten to one line, then
      // redact once more so what is stored reads the same when it is checked again.
      text=redactDiagnosticText(redactDiagnosticText(text).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufffd]+/g,' ')
        .replace(/ {2,}/g,' ').trim());
      if(!text)return null;
      const characters=Array.from(text);
      return characters.length>REVIEW_STDERR_TAIL_CHARS
        ?'…'+characters.slice(characters.length-REVIEW_STDERR_TAIL_CHARS+1).join(''):text;
    },
  });
}
// What a journal record or a status may carry: the shape finish() produces.
export const validStderrTail=value=>typeof value==='string'&&value.length>0
  &&Array.from(value).length<=REVIEW_STDERR_TAIL_CHARS
  &&!/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(value)
  &&redactDiagnosticText(value)===value;
