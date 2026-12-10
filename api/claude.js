// Beleg mit Claude (Anthropic) auslesen.
//
// Warum zusätzlich zur Google-Texterkennung? Die Regeln in detect.js arbeiten
// nur mit dem nackten Text. Claude sieht den Beleg wie ein Mensch: Logo,
// Briefkopf, Steuertabelle, Spalten. Dadurch werden Aussteller (statt
// Empfänger) und Brutto/Netto deutlich zuverlässiger erkannt.
//
// Ohne ANTHROPIC_API_KEY passiert hier nichts – der Bot arbeitet dann wie
// bisher nur mit Google Vision + detect.js.
//
// Der Rechen-Check (checkClaudeResult) ist eine reine Funktion ohne Netzwerk
// und wird in test/claude.test.mjs geprüft.

const API_URL = 'https://api.anthropic.com/v1/messages';

// Erstes Modell wird versucht; ist es nicht verfügbar, das nächste.
export function claudeModels() {
  const fromEnv = (process.env.CLAUDE_MODEL || '').split(',').map((s) => s.trim()).filter(Boolean);
  return fromEnv.length ? fromEnv : ['claude-sonnet-5-5', 'claude-sonnet-4-6'];
}

export function claudeEnabled() {
  return !!process.env.ANTHROPIC_API_KEY;
}

const TOOL = {
  name: 'beleg_erfassen',
  description: 'Erfasst die ausgelesenen Daten eines Belegs / einer Rechnung.',
  input_schema: {
    type: 'object',
    properties: {
      pruefung: {
        type: 'string',
        description:
          'ZUERST ausfüllen, kurz: Wer ist Aussteller (woran erkannt)? Welche gedruckte Zeile ist der ' +
          'Endbetrag (Brutto), welche Netto? Rechenprobe Netto + USt = Brutto je Steuersatz und Summe.'
      },
      supplier: {
        type: 'string',
        description:
          'Name des AUSSTELLERS. Passt er zu einem Namen aus der Liste BEKANNTE LIEFERANTEN, exakt diesen Namen verwenden.'
      },
      supplier_legal: {
        type: 'string',
        description: 'Vollständiger Firmenname mit Rechtsform, wie gedruckt (z. B. "METRO Cash & Carry Österreich GmbH").'
      },
      supplier_uid: { type: 'string', description: 'UID des AUSSTELLERS (z. B. ATU12345678), nicht die des Empfängers.' },
      known_supplier: { type: 'boolean', description: 'true, wenn supplier aus der Liste BEKANNTE LIEFERANTEN stammt.' },
      document_type: { type: 'string', enum: ['Rechnung', 'Kassenbon', 'Gutschrift', 'Quittung', 'Sonstiges'] },
      invoice_date: { type: 'string', description: 'Rechnungs-/Belegdatum als YYYY-MM-DD, leer wenn nicht lesbar.' },
      receipt_number: { type: 'string', description: 'Rechnungs- bzw. Belegnummer, leer wenn keine.' },
      currency: { type: 'string' },
      total_gross: {
        type: 'number',
        description: 'Endbetrag INKLUSIVE USt – was tatsächlich zu zahlen ist (ohne Trinkgeld). Bei Gutschrift positiv angeben.'
      },
      tip: { type: 'number', description: 'Trinkgeld, falls ausgewiesen, sonst 0.' },
      vat_breakdown: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            rate: { type: 'number' },
            net: { type: 'number' },
            vat: { type: 'number' },
            gross: { type: 'number' }
          },
          required: ['rate', 'net', 'vat', 'gross']
        }
      },
      reverse_charge: { type: 'boolean' },
      invoice_count: {
        type: 'integer',
        description: 'Anzahl einzelner Rechnungen in der Datei (Amazon legt oft mehrere in ein PDF). Sonst 1.'
      },
      warning: { type: 'string', description: 'Was unsicher oder unlesbar war. Leer, wenn alles klar.' }
    },
    required: ['pruefung', 'supplier', 'total_gross', 'vat_breakdown', 'invoice_date']
  }
};

function buildPrompt({ knownSuppliers = [], ownCompanies = [], hint = '' }) {
  const own = ownCompanies.length ? ownCompanies.join(', ') : 'Zeytoon GmbH';
  const known = knownSuppliers.length
    ? `\n\nBEKANNTE LIEFERANTEN (wenn der Aussteller einer davon ist, in "supplier" EXAKT diesen Namen verwenden und known_supplier=true setzen):\n- ${knownSuppliers.join('\n- ')}`
    : '';
  let p = `Du bist ein sorgfältiger Buchhaltungs-Assistent für ein Restaurant in Wien. Lies den Beleg / die Rechnung aus und rufe das Tool "beleg_erfassen" auf. Mehrere Bilder sind Seiten EINER Rechnung.

WER IST DER LIEFERANT (supplier)?
- Der Lieferant ist der AUSSTELLER: Logo/Briefkopf, Absenderzeile, Fußzeile mit Firmenbuch-Nr., UID, IBAN, Impressum.
- NICHT der Rechnungsempfänger. Unsere eigene Firma (${own}, Restaurant Toranj, Ungargasse 6, 1030 Wien, UID ATU77613478) steht als Empfänger drauf und ist NIE der Lieferant; ihre UID ist NIE supplier_uid.
- Kassenbons: der Händler oben am Bon (z. B. BILLA, HOFER, METRO, SPAR, Tankstelle).
- Rechnungen im Amazon-Vordruck (Amazon EU S.à r.l., "Verkauft von …" über Amazon): supplier = "Amazon".
- Steht "Zahlung über Amazon/PayPal/Klarna" nur als Zahlungsart auf einer fremden Rechnung, ist das NICHT der Lieferant.
- Ein Produkt- oder Markenname einzelner Artikel ist NIE der Lieferant.

BRUTTO / NETTO – GENAU UNTERSCHEIDEN:
- total_gross = Endbetrag INKLUSIVE Umsatzsteuer, also was bezahlt wird: "Summe", "Gesamt", "Total", "Zu zahlen", "Rechnungsbetrag", "Endbetrag", "Gesamtbetrag inkl. USt/MwSt", "SUMME EUR".
- NICHT "Gegeben"/"Bar gegeben" (an der Kassa übergebenes Geld) und NICHT "Rückgeld".
- Netto-Wörter: "Netto", "exkl. USt", "zzgl. USt", "Summe netto", "Warenwert", "Zwischensumme" (wenn USt erst danach addiert wird).
- Großhändler (METRO, Transgourmet, Kastner …) zeigen Positionen oft NETTO und addieren die USt am Ende – dann ist die letzte Summe nach der USt das Brutto.
- Kassenbons haben unten oft eine Steuer-Tabelle (z. B. "A 20% / B 10%" mit Netto | MwSt | Brutto). Nimm vat_breakdown genau aus dieser Tabelle.
- Österreichische USt-Sätze: 20, 13, 10, 0 %. Pro vorkommendem Satz EINE Zeile in vat_breakdown.
- Pfand/Leergut/Gebühren ohne USt: eigene Zeile mit rate 0.
- Ausländische Rechnung ohne USt-Ausweis / "Reverse Charge" / "Steuerschuldnerschaft des Leistungsempfängers": rate 0, vat 0, reverse_charge=true.
- Trinkgeld nicht in total_gross, sondern in tip. Rabatte/Skonto: Beträge NACH Rabatt.
- Wenn nur Brutto + Satz lesbar sind: Netto = Brutto / (1 + Satz/100), USt = Brutto − Netto.
- Mehrere Rechnungen in einer Datei: alle zusammenzählen und invoice_count setzen.

RECHENPROBE (Pflicht, kurz in "pruefung"):
- Je Zeile net + vat = gross und vat ≈ net × rate/100 (±0,02).
- Summe aller gross = total_gross. Passt es nicht, hast du Brutto und Netto vertauscht oder eine Zeile übersehen – nochmal hinschauen.

FORMAT:
- "1.234,56" bedeutet 1234.56. Zahlen mit Punkt als Dezimaltrenner.
- Datum = Rechnungs-/Belegdatum (nicht Liefer-, Fälligkeits- oder Bestelldatum).
- Nichts erfinden: Unlesbares leer lassen bzw. 0 und in "warning" vermerken.${known}`;
  if (hint) {
    p += `\n\nACHTUNG – eine erste Auswertung dieses Belegs hatte folgende Fehler. Schau den Beleg nochmal genau an und korrigiere:\n${hint}`;
  }
  return p;
}

function mediaBlock(file) {
  const data = file.buffer.toString('base64');
  if (file.mediaType === 'application/pdf') {
    return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
  }
  return { type: 'image', source: { type: 'base64', media_type: file.mediaType, data } };
}

async function callClaude(files, opts) {
  const key = process.env.ANTHROPIC_API_KEY;
  let lastErr = null;
  for (const model of claudeModels()) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 90_000);
    try {
      const res = await fetch(API_URL, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'content-type': 'application/json',
          'x-api-key': key,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model,
          max_tokens: 2048,
          tools: [TOOL],
          tool_choice: { type: 'tool', name: TOOL.name },
          messages: [
            {
              role: 'user',
              content: [...files.map(mediaBlock), { type: 'text', text: buildPrompt(opts) }]
            }
          ]
        })
      });
      const body = await res.json().catch(() => ({}));
      if (res.status === 404 || (res.status === 400 && /model/i.test(body?.error?.message || ''))) {
        // Modell (noch) nicht verfügbar -> nächstes probieren
        lastErr = new Error(`Modell ${model}: ${body?.error?.message || res.status}`);
        continue;
      }
      if (!res.ok) throw new Error(`Claude ${res.status}: ${body?.error?.message || 'unbekannter Fehler'}`);
      const block = (body.content || []).find((b) => b.type === 'tool_use');
      if (!block) throw new Error('Claude lieferte keine strukturierte Antwort');
      return { ...block.input, _model: model };
    } catch (error) {
      lastErr = error;
      if (error.name === 'AbortError') throw new Error('Claude: Zeitüberschreitung');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('Kein Claude-Modell verfügbar');
}

// ---------- Rechen-Check ----------

const r2 = (n) => Math.round(n * 100) / 100;

function num(x) {
  if (typeof x === 'number' && isFinite(x)) return x;
  const n = parseFloat(String(x ?? '').replace(',', '.'));
  return isFinite(n) ? n : 0;
}

function keyOf(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9äöüß]/g, '');
}

function isOwnCompany(name, ownCompanies) {
  const k = keyOf(name);
  if (!k) return false;
  return ownCompanies.some((o) => keyOf(o) && k.includes(keyOf(o)));
}

/**
 * Rechnet das Ergebnis nach, füllt Lücken und korrigiert eindeutige Fehler.
 * Gibt { data, issues, notes } zurück; issues = offene Unstimmigkeiten.
 */
export function checkClaudeResult(raw, { ownCompanies = ['zeytoon'], ownUids = ['ATU77613478'] } = {}) {
  const data = { ...raw };
  const issues = [];
  const notes = [];

  // Eigene Firma darf nie Lieferant sein
  const uidKey = (u) => String(u || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (ownUids.map(uidKey).includes(uidKey(data.supplier_uid))) data.supplier_uid = '';
  if (isOwnCompany(data.supplier, ownCompanies)) {
    if (data.supplier_legal && !isOwnCompany(data.supplier_legal, ownCompanies)) {
      data.supplier = data.supplier_legal;
    } else {
      data.supplier = '';
      issues.push('Als Lieferant wurde unsere eigene Firma erkannt – gesucht ist der AUSSTELLER der Rechnung.');
    }
  }

  // Steuerzeilen ergänzen und prüfen
  const rows = [];
  for (const r of data.vat_breakdown || []) {
    let rate = num(r.rate);
    let net = num(r.net);
    let vat = num(r.vat);
    let gross = num(r.gross);
    if (!net && !vat && !gross) continue;
    if (gross && !net) net = vat ? gross - vat : gross / (1 + rate / 100);
    if (net && !gross) gross = vat ? net + vat : net * (1 + rate / 100);
    if (!vat && rate > 0) vat = gross - net;
    net = r2(net);
    vat = r2(vat);
    gross = r2(gross);

    if (rate > 0 && Math.abs(net + vat - gross) > 0.03) {
      issues.push(`${rate} %-Zeile: Netto ${net} + USt ${vat} ergibt nicht Brutto ${gross}.`);
    } else if (rate > 0 && net && Math.abs((net * rate) / 100 - vat) > Math.max(0.05, 0.015 * vat)) {
      const real = (vat / net) * 100;
      const match = [20, 13, 10].reduce((a, b) => (Math.abs(b - real) < Math.abs(a - real) ? b : a));
      if (Math.abs(match - real) < 0.6) {
        notes.push(`Steuersatz ${rate} % → ${match} % korrigiert`);
        rate = match;
      } else {
        issues.push(`${rate} %-Zeile: USt ${vat} passt nicht zu Netto ${net} × ${rate} %.`);
      }
    }
    rows.push({ rate, net, vat, gross });
  }

  let total = num(data.total_gross);
  const sumGross = r2(rows.reduce((s, r) => s + r.gross, 0));
  const sumNet = r2(rows.reduce((s, r) => s + r.net, 0));

  if (!total && sumGross) total = sumGross;
  if (rows.length && Math.abs(sumGross - total) > 0.05) {
    if (Math.abs(sumNet - total) <= 0.05 && sumGross > total) {
      notes.push('Brutto war als Netto gelesen – korrigiert');
      total = sumGross;
    } else {
      issues.push(`Steuerzeilen ergeben ${sumGross} brutto, Gesamtbetrag ist aber ${total}.`);
    }
  }
  if (!rows.length && total && !data.reverse_charge) {
    issues.push('Keine USt-Aufteilung erkennbar.');
  }
  if (!total) issues.push('Kein Gesamtbetrag erkannt.');

  // Datum prüfen
  if (data.invoice_date && !/^\d{4}-\d{2}-\d{2}$/.test(data.invoice_date)) data.invoice_date = '';

  data.vat_breakdown = rows;
  data.total_gross = r2(total);
  data.vat_total = r2(rows.reduce((s, r) => s + r.vat, 0));
  data.net_total = rows.length ? sumNet : r2(total - data.vat_total);
  return { data, issues, notes };
}

/**
 * Lohnt ein zweiter Leseversuch? Nicht bei reinen Cent-Rundungen, die der
 * Rechen-Check ohnehin meldet; schon bei fehlendem Betrag/Lieferant oder einer
 * Abweichung von mehr als 0,10 €.
 */
export function needsSecondRead(result) {
  const d = result.data || {};
  if (!num(d.total_gross) || !String(d.supplier || '').trim()) return true;
  const n = (x) => parseFloat(x);
  return result.issues.some((issue) => {
    let m = issue.match(/Netto (-?[\d.]+) \+ USt (-?[\d.]+) ergibt nicht Brutto (-?[\d.]+)/);
    if (m) return Math.abs(n(m[1]) + n(m[2]) - n(m[3])) > 0.1;
    m = issue.match(/^(-?[\d.]+) %-Zeile: USt (-?[\d.]+) passt nicht zu Netto (-?[\d.]+)/);
    if (m) return Math.abs((n(m[3]) * n(m[1])) / 100 - n(m[2])) > 0.1;
    m = issue.match(/Steuerzeilen ergeben (-?[\d.]+) brutto, Gesamtbetrag ist aber (-?[\d.]+)/);
    if (m) return Math.abs(n(m[1]) - n(m[2])) > 0.1;
    return true; // alles andere (eigene Firma, keine USt-Aufteilung, kein Betrag)
  });
}

/**
 * Beleg lesen: Claude fragen, nachrechnen, bei Unstimmigkeiten einmal mit
 * Hinweis nachlesen lassen. Wirft bei technischem Fehler.
 */
export async function readReceiptWithClaude(files, opts = {}) {
  const first = await callClaude(files, opts);
  let best = checkClaudeResult(first, opts);
  best.attempts = 1;

  // Zweiter Leseversuch kostet noch einmal die volle Claude-Zeit. Nur wenn es
  // sich lohnt: ein Betrag fehlt/passt nicht oder der Lieferant ist offen.
  if (best.issues.length && needsSecondRead(best)) {
    try {
      const hint = best.issues.map((i) => `- ${i}`).join('\n');
      const second = checkClaudeResult(await callClaude(files, { ...opts, hint }), opts);
      if (second.issues.length < best.issues.length) best = second;
      best.attempts = 2;
    } catch (error) {
      console.error('Claude 2. Versuch fehlgeschlagen:', error.message);
    }
  }
  return best;
}
