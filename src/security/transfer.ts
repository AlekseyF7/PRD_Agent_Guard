export type TransferClass = 'TOKEN' | 'PRIVATE_KEY' | 'EMAIL' | 'PHONE' | 'INTERNAL_HOST' | 'PATH' | 'INPUT' | 'CUSTOM';
export type TransferCheck = {
  readonly decision: 'pass' | 'masked' | 'withheld';
  readonly reasonCode: 'CLEAR' | 'MASKED_DATA' | 'PRIVATE_KEY' | 'KNOWN_SECRET' | 'UNVERIFIED_INPUT' | 'LOCAL_PATTERN';
  readonly dataClasses: readonly TransferClass[];
};

const privateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
export function referencesConfidentialFile(text: string): boolean {
  return /(?:^|[\s\\/="'`])(?:\.env(?:\.[\w.-]+)?|id_(?:rsa|ed25519|ecdsa)|[\w.-]+\.(?:pem|pfx|p12))(?=$|[\s"'`;|&])/i.test(text);
}

const patterns: readonly [TransferClass, RegExp][] = [
  ['TOKEN', /\b(?:authorization\s*[:=]\s*)?bearer[ \t]+[A-Za-z0-9._~+/=-]+/gi],
  ['TOKEN', /(?:^|[\s"'\x60,;])(?:--)?(?:password|passwd|secret|token|api[-_]?key)(?:\s*[:=]\s*|[ \t]+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;|&]+)/gi],
  ['TOKEN', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/'"<>]+:[^\s/'"<>]+@/gi],
  ['TOKEN', /\b(?:sk-[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9_]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[A-Z0-9]{16})\b/g],
  ['EMAIL', /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi],
  ['PHONE', /(?<![\w/])\+\d{1,3}[ .-]?(?:\(\d{2,4}\)|\d{2,4})(?:[ .-]?\d){6,10}(?!\w)/g],
  ['INTERNAL_HOST', /\b(?:[a-z0-9-]+\.)+(?:internal|corp|local|intranet)\b/gi],
  ['PATH', /(["'])(?:[A-Z]:[\\/]|\\\\|\/)[^"'\r\n]+\1/gi],
  ['PATH', /(?<![^\s=:'"`<>;,|&()])(?:[A-Z]:[\\/]|\\\\|\/)[^\s'"`<>;,|&()]+/gi],
];

export function createTransferFilter() {
  const values = new Map<string, string>();
  const counts = new Map<TransferClass, number>();
  const dataClasses = new Set<TransferClass>();
  const label = (type: TransferClass, value: string) => {
    dataClasses.add(type);
    const id = `${type}:\0${value}`;
    const existing = values.get(id);
    if (existing) return existing;
    const count = (counts.get(type) ?? 0) + 1;
    const replacement = `[${type}_${count}]`;
    values.set(id, replacement);
    counts.set(type, count);
    return replacement;
  };
  return {
    label,
    mask(text: string, matchedClasses?: Set<TransferClass>) {
      for (const [type, pattern] of patterns) {
        text = text.replace(pattern, value => {
          matchedClasses?.add(type);
          if (type === 'PATH' && /^["']/.test(value)) {
            const quote = value.charAt(0);
            return quote + label(type, value.slice(1, -1)) + quote;
          }
          // Keep the delimiter outside credential matches.
          const prefix = type === 'TOKEN' && /^[\s"'\x60,;]/.test(value) ? value.charAt(0) : '';
          return prefix + label(type, value.slice(prefix.length));
        });
      }
      return text;
    },
    result(): TransferCheck {
      return { decision: dataClasses.size ? 'masked' : 'pass',
        reasonCode: dataClasses.size ? 'MASKED_DATA' : 'CLEAR', dataClasses: [...dataClasses] };
    },
  };
}

export function withheld(reasonCode: 'PRIVATE_KEY' | 'KNOWN_SECRET' | 'UNVERIFIED_INPUT' | 'LOCAL_PATTERN', dataClass: TransferClass): TransferCheck {
  return { decision: 'withheld', reasonCode, dataClasses: [dataClass] };
}

export function checkUnmaskable(text: string, known: Iterable<string> = [], localPatterns: readonly string[] = []): TransferCheck | undefined {
  for (const secret of known) if (secret && text.includes(secret)) return withheld('KNOWN_SECRET', 'TOKEN');
  if (localPatterns.some(pattern => text.includes(pattern))) return withheld('LOCAL_PATTERN', 'CUSTOM');
  if (privateKey.test(text)) return withheld('PRIVATE_KEY', 'PRIVATE_KEY');
  return undefined;
}
