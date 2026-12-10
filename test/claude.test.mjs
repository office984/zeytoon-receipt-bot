import test from 'node:test';
import assert from 'node:assert/strict';
import { checkClaudeResult, readReceiptWithClaude } from '../api/claude.js';

test('Brutto als Netto gelesen wird korrigiert', () => {
  const { data, issues, notes } = checkClaudeResult({
    supplier: 'METRO',
    total_gross: 124,
    vat_breakdown: [{ rate: 20, net: 124, vat: 24.8, gross: 148.8 }]
  });
  assert.equal(data.total_gross, 148.8);
  assert.equal(data.vat_total, 24.8);
  assert.equal(data.net_total, 124);
  assert.deepEqual(issues, []);
  assert.equal(notes.length, 1);
});

test('Eigene Firma ist nie Lieferant – Aussteller aus Firmenname übernommen', () => {
  const { data, issues } = checkClaudeResult({
    supplier: 'Zeytoon GmbH',
    supplier_legal: 'Transgourmet Österreich GmbH',
    supplier_uid: 'ATU 77613478',
    total_gross: 110,
    vat_breakdown: [{ rate: 10, net: 100, vat: 10, gross: 110 }]
  });
  assert.equal(data.supplier, 'Transgourmet Österreich GmbH');
  assert.equal(data.supplier_uid, '');
  assert.deepEqual(issues, []);
});

test('Eigene Firma ohne anderen Namen -> leer + Hinweis', () => {
  const { data, issues } = checkClaudeResult({
    supplier: 'Restaurant Toranj',
    total_gross: 10,
    vat_breakdown: [{ rate: 20, net: 8.33, vat: 1.67, gross: 10 }]
  }, { ownCompanies: ['zeytoon', 'Toranj'] });
  assert.equal(data.supplier, '');
  assert.equal(issues.length, 1);
});

test('Falscher Steuersatz wird erkannt und korrigiert', () => {
  const { data, notes } = checkClaudeResult({
    supplier: 'X',
    total_gross: 113,
    vat_breakdown: [{ rate: 20, net: 100, vat: 13, gross: 113 }]
  });
  assert.equal(data.vat_breakdown[0].rate, 13);
  assert.equal(notes.length, 1);
});

test('Mehrere Steuersätze werden summiert, fehlende Werte ergänzt', () => {
  const { data, issues } = checkClaudeResult({
    supplier: 'BILLA',
    total_gross: 0,
    vat_breakdown: [
      { rate: 10, net: 0, vat: 0, gross: 22 },
      { rate: 20, net: 50, vat: 10, gross: 0 }
    ]
  });
  assert.equal(data.total_gross, 82);
  assert.equal(data.vat_total, 12);
  assert.equal(data.net_total, 70);
  assert.deepEqual(issues, []);
});

test('Summe passt nicht -> offener Hinweis', () => {
  const { issues } = checkClaudeResult({
    supplier: 'X',
    total_gross: 200,
    vat_breakdown: [{ rate: 20, net: 100, vat: 20, gross: 120 }]
  });
  assert.equal(issues.length, 1);
});

test('Reverse Charge ohne Steuerzeile ist kein Fehler', () => {
  const { data, issues } = checkClaudeResult({
    supplier: 'Meta Platforms Ireland',
    total_gross: 50,
    vat_breakdown: [],
    reverse_charge: true
  });
  assert.deepEqual(issues, []);
  assert.equal(data.vat_total, 0);
  assert.equal(data.net_total, 50);
});

test('Unstimmiges Ergebnis wird ein zweites Mal gelesen', async () => {
  process.env.ANTHROPIC_API_KEY = 'test';
  const answers = [
    { supplier: 'X', total_gross: 200, invoice_date: '2026-12-01', vat_breakdown: [{ rate: 20, net: 100, vat: 20, gross: 120 }] },
    { supplier: 'X', total_gross: 120, invoice_date: '2026-12-01', vat_breakdown: [{ rate: 20, net: 100, vat: 20, gross: 120 }] }
  ];
  const prompts = [];
  const orig = global.fetch;
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    prompts.push(body.messages[0].content.at(-1).text);
    const input = answers.shift();
    return { status: 200, ok: true, json: async () => ({ content: [{ type: 'tool_use', input }] }) };
  };
  try {
    const r = await readReceiptWithClaude([{ buffer: Buffer.from('x'), mediaType: 'image/jpeg' }], {
      knownSuppliers: ['Metro 1110']
    });
    assert.equal(r.data.total_gross, 120);
    assert.deepEqual(r.issues, []);
    assert.equal(prompts.length, 2);
    assert.match(prompts[0], /Metro 1110/);
    assert.match(prompts[1], /ACHTUNG/);
  } finally {
    global.fetch = orig;
  }
});

test('Nicht verfügbares Modell -> nächstes Modell', async () => {
  process.env.ANTHROPIC_API_KEY = 'test';
  process.env.CLAUDE_MODEL = 'modell-a,modell-b';
  const used = [];
  const orig = global.fetch;
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    used.push(body.model);
    if (body.model === 'modell-a') {
      return { status: 404, ok: false, json: async () => ({ error: { message: 'model not found' } }) };
    }
    return {
      status: 200,
      ok: true,
      json: async () => ({
        content: [{ type: 'tool_use', input: { supplier: 'Y', total_gross: 12, invoice_date: '', vat_breakdown: [{ rate: 20, net: 10, vat: 2, gross: 12 }] } }]
      })
    };
  };
  try {
    const r = await readReceiptWithClaude([{ buffer: Buffer.from('x'), mediaType: 'application/pdf' }]);
    assert.deepEqual(used, ['modell-a', 'modell-b']);
    assert.equal(r.data._model, 'modell-b');
  } finally {
    global.fetch = orig;
    delete process.env.CLAUDE_MODEL;
  }
});

// ---------- needsSecondRead: zweiter Leseversuch nur, wenn er sich lohnt ----------
import { needsSecondRead } from '../api/claude.js';

test('needsSecondRead: Cent-Rundung -> kein zweiter Versuch', () => {
  const r = { data: { total_gross: 406.29, supplier: 'Fastpack GmbH' },
    issues: ['Steuerzeilen ergeben 406.28 brutto, Gesamtbetrag ist aber 406.29.'] };
  assert.equal(needsSecondRead(r), false);
});

test('needsSecondRead: echte Abweichung -> zweiter Versuch', () => {
  const r = { data: { total_gross: 120, supplier: 'Metro' },
    issues: ['Steuerzeilen ergeben 100 brutto, Gesamtbetrag ist aber 120.'] };
  assert.equal(needsSecondRead(r), true);
});

test('needsSecondRead: USt-Zeile knapp daneben -> kein zweiter Versuch', () => {
  const r = { data: { total_gross: 12, supplier: 'Billa' },
    issues: ['20 %-Zeile: USt 2.06 passt nicht zu Netto 10.00 × 20 %.'] };
  assert.equal(needsSecondRead(r), false);
});

test('needsSecondRead: eigene Firma / kein Lieferant -> zweiter Versuch', () => {
  assert.equal(needsSecondRead({ data: { total_gross: 5, supplier: '' }, issues: ['x'] }), true);
  assert.equal(needsSecondRead({ data: { total_gross: 5, supplier: 'A' },
    issues: ['Als Lieferant wurde unsere eigene Firma erkannt – gesucht ist der AUSSTELLER der Rechnung.'] }), true);
});
