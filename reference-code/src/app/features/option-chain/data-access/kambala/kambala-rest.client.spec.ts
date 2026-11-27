import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { KambalaRestClient, KAMBALA_REST_BASE } from './kambala-rest.client';
import { KambalaError, NOREN_SESSION_CONFIG, NorenSessionConfig, OrderLeg, SessionExpiredError } from './kambala.types';

/** One backslash (keeps the unicode-escape expectations readable). */
const BS = String.fromCharCode(92);

function jDataOf(body: unknown): Record<string, unknown> {
  return JSON.parse(String(body).split('&')[0]!.slice('jData='.length));
}

describe('KambalaRestClient', () => {
  let client: KambalaRestClient;
  let http: HttpTestingController;
  const BASE = 'https://api.test';
  /** The session getter's value. Default: a v2 OAuth session (fake token). */
  let cfg: NorenSessionConfig;
  const V2: NorenSessionConfig = { url: 'wss://x', uid: 'U1', actid: 'A1', accessToken: 'fake-access-token' };
  const LEGACY: NorenSessionConfig = { url: 'wss://x', uid: 'U1', actid: 'A1', susertoken: 'tok&en=1' };

  beforeEach(() => {
    cfg = V2;
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: KAMBALA_REST_BASE, useValue: BASE },
        { provide: NOREN_SESSION_CONFIG, useValue: () => cfg },
      ],
    });
    client = TestBed.inject(KambalaRestClient);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('v2 session: POSTs jData (uid inside) with Authorization: Bearer <accessToken> and no jKey', async () => {
    const p = client.getOptionChain('NFO', 'M&M25NOV2800CE', 2800, 10);
    const req = http.expectOne(`${BASE}/GetOptionChain`);
    expect(req.request.method).toBe('POST');
    expect(req.request.headers.get('Authorization')).toBe('Bearer fake-access-token');
    expect(req.request.headers.get('Content-Type')).toBe('application/x-www-form-urlencoded');
    const body = String(req.request.body);
    expect(body).not.toContain('jKey');
    expect(body).not.toContain('fake-access-token'); // the token travels in the header only
    expect(body).toBe(`jData={"uid":"U1","tsym":"M${BS}u0026M25NOV2800CE","exch":"NFO","strprc":"2800","cnt":"10"}`);
    expect(jDataOf(body)['uid']).toBe('U1');
    req.flush({ stat: 'Ok', values: [] });
    expect(await p).toEqual([]);
  });

  it('v2 session: reads the session per call (a new token after re-login is used at once)', async () => {
    cfg = { ...V2, accessToken: 'fresh-token' };
    const p = client.getIndexList('NSE');
    const req = http.expectOne(`${BASE}/GetIndexList`);
    expect(req.request.headers.get('Authorization')).toBe('Bearer fresh-token');
    req.flush({ stat: 'Ok', values: [] });
    await p;
  });

  it('v2 session: HTTP 401 maps to SessionExpiredError (with or without a Not_Ok body)', async () => {
    const p = client.getIndexList('NSE');
    http.expectOne(`${BASE}/GetIndexList`).flush({ stat: 'Not_Ok', emsg: 'Unauthorized' }, { status: 401, statusText: 'Unauthorized' });
    await expect(p).rejects.toBeInstanceOf(SessionExpiredError);

    const p2 = client.getIndexList('NSE');
    http.expectOne(`${BASE}/GetIndexList`).flush('', { status: 401, statusText: 'Unauthorized' });
    await expect(p2).rejects.toBeInstanceOf(SessionExpiredError);
  });

  it('"Invalid Token" / "invalid access token" emsg (any case) maps to SessionExpiredError', async () => {
    for (const emsg of ['Invalid Token', 'Error : invalid access token', 'SESSION EXPIRED : x']) {
      const p = client.getIndexList('NSE');
      http.expectOne(`${BASE}/GetIndexList`).flush({ stat: 'Not_Ok', emsg }, { status: 400, statusText: 'Bad Request' });
      await expect(p, emsg).rejects.toBeInstanceOf(SessionExpiredError);
    }
  });

  it('other HTTP errors without a Not_Ok body are passed on unchanged', async () => {
    const p = client.getIndexList('NSE');
    http.expectOne(`${BASE}/GetIndexList`).flush('oops', { status: 502, statusText: 'Bad Gateway' });
    const err = await p.catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(KambalaError);
  });

  it('userDetails POSTs UserDetails with jData {uid} and returns actid / exarr', async () => {
    const p = client.userDetails();
    const req = http.expectOne(`${BASE}/UserDetails`);
    expect(req.request.headers.get('Authorization')).toBe('Bearer fake-access-token');
    expect(jDataOf(req.request.body)).toEqual({ uid: 'U1' });
    req.flush({ stat: 'Ok', actid: 'A1', uname: 'TEST USER', exarr: ['NSE', 'NFO'] });
    expect(await p).toMatchObject({ actid: 'A1', exarr: ['NSE', 'NFO'] });
  });

  it('legacy session (susertoken only, for TradeSmart\x27s web session): form-encoded jData and jKey, no Authorization header', async () => {
    cfg = LEGACY;
    const p = client.getOptionChain('NFO', 'M&M25NOV2800CE', 2800, 10);
    const req = http.expectOne(`${BASE}/GetOptionChain`);
    expect(req.request.method).toBe('POST');
    expect(req.request.headers.get('Content-Type')).toBe('application/x-www-form-urlencoded');
    expect(req.request.headers.has('Authorization')).toBe(false);
    const jData = { uid: 'U1', tsym: 'M&M25NOV2800CE', exch: 'NFO', strprc: '2800', cnt: '10' };
    expect(req.request.body).toBe(
      // Raw JSON (the v2 server rejects a URL-encoded jData); & % + are unicode escapes inside it: M&M -> M&M.
      `jData={"uid":"U1","tsym":"M${BS}u0026M25NOV2800CE","exch":"NFO","strprc":"2800","cnt":"10"}&jKey=${encodeURIComponent('tok&en=1')}`,
    );
    const [jPart] = String(req.request.body).split('&jKey=');
    expect(jPart).not.toMatch(/[&%+]/); // nothing form-special inside the JSON
    expect(JSON.parse(jPart!.slice('jData='.length))).toEqual(jData);
    req.flush({ stat: 'Ok', values: [{ exch: 'NFO', tsym: 'X', token: '1', optt: 'CE', strprc: '2800', pp: '2', ti: '0.05', ls: '75' }] });
    const rows = await p;
    expect(rows[0]!.token).toBe('1');
  });

  it('sends all jData values as strings', async () => {
    const p = client.getOptionChain('NFO', 'T', 24500.5, 8);
    const req = http.expectOne(`${BASE}/GetOptionChain`);
    const jData = jDataOf(req.request.body);
    expect(jData['strprc']).toBe('24500.5');
    expect(jData['cnt']).toBe('8');
    req.flush({ stat: 'Ok', values: [] });
    await p;
  });

  it('rejects with SessionExpiredError on Session Expired', async () => {
    const p = client.getOptionChain('NFO', 'T', 1, 1);
    http.expectOne(`${BASE}/GetOptionChain`).flush({
      stat: 'Not_Ok', emsg: 'Session Expired : Invalid Session Key',
    });
    await expect(p).rejects.toBeInstanceOf(SessionExpiredError);
  });

  it('rejects other Not_Ok with KambalaError carrying emsg (not SessionExpiredError)', async () => {
    const p = client.getLinkedScrips('NSE', '26000');
    http.expectOne(`${BASE}/GetLinkedScrips`).flush({ stat: 'Not_Ok', emsg: 'Error Occurred : 5 "no data"' });
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KambalaError);
    expect(err).not.toBeInstanceOf(SessionExpiredError);
    expect((err as Error).message).toBe('Error Occurred : 5 "no data"');
  });

  it('getLinkedScrips sends uid/exch/token and returns the parsed response', async () => {
    const p = client.getLinkedScrips('NSE', '26000');
    const req = http.expectOne(`${BASE}/GetLinkedScrips`);
    expect(jDataOf(req.request.body)).toEqual({ uid: 'U1', exch: 'NSE', token: '26000' });
    const body = { stat: 'Ok', opt_exp: [{ exd: '25-NOV-2026', exch: 'NFO', tsym: 'NIFTY25NOV26C24500' }] };
    req.flush(body);
    expect(await p).toEqual(body);
  });

  it('searchScrip maps values to {exch, tsym, token, name}', async () => {
    const p = client.searchScrip('NIFTY');
    const req = http.expectOne(`${BASE}/SearchScrip`);
    expect(jDataOf(req.request.body)).toEqual({ uid: 'U1', stext: 'NIFTY' });
    req.flush({
      stat: 'Ok',
      values: [
        { exch: 'NSE', tsym: 'NIFTY-EQ', token: '1', cname: 'Nifty Co' },
        { exch: 'NFO', tsym: 'NIFTY25NOV', token: '2', symname: 'NIFTY' },
        { exch: 'NFO', tsym: 'ONLYSYM', token: '3' },
      ],
    });
    expect(await p).toEqual([
      { exch: 'NSE', tsym: 'NIFTY-EQ', token: '1', name: 'Nifty Co' },
      { exch: 'NFO', tsym: 'NIFTY25NOV', token: '2', name: 'NIFTY' },
      { exch: 'NFO', tsym: 'ONLYSYM', token: '3', name: 'ONLYSYM' },
    ]);
  });

  it('searchScrip returns [] for Not_Ok "No Data :" but still throws other errors', async () => {
    const p = client.searchScrip('ZZZ');
    http.expectOne(`${BASE}/SearchScrip`).flush({ stat: 'Not_Ok', emsg: 'No Data :' });
    expect(await p).toEqual([]);

    const p2 = client.searchScrip('A');
    http.expectOne(`${BASE}/SearchScrip`).flush({ stat: 'Not_Ok', emsg: 'Invalid Input : x' });
    await expect(p2).rejects.toBeInstanceOf(KambalaError);

    const p3 = client.searchScrip('A');
    http.expectOne(`${BASE}/SearchScrip`).flush({ stat: 'Not_Ok', emsg: 'Session Expired : Invalid Session Key' });
    await expect(p3).rejects.toBeInstanceOf(SessionExpiredError);
  });

  it('getLinkedScrips: Not_Ok "No Data" (e.g. a commodity without options) is an empty result; other errors still throw', async () => {
    const p = client.getLinkedScrips('MCX', '777');
    http.expectOne(`${BASE}/GetLinkedScrips`).flush({ stat: 'Not_Ok', emsg: 'No Data :' });
    expect(await p).toEqual({ stat: 'Ok', opt_exp: [] });

    const p2 = client.getLinkedScrips('MCX', '777');
    http.expectOne(`${BASE}/GetLinkedScrips`).flush({ stat: 'Not_Ok', emsg: 'Invalid Input : x' });
    await expect(p2).rejects.toBeInstanceOf(KambalaError);

    const p3 = client.getLinkedScrips('MCX', '777');
    http.expectOne(`${BASE}/GetLinkedScrips`).flush({ stat: 'Not_Ok', emsg: 'Session Expired : Invalid Session Key' });
    await expect(p3).rejects.toBeInstanceOf(SessionExpiredError);
  });

  const leg = (tsym: string, qty: number, prc: number, trantype: 'B' | 'S'): OrderLeg =>
    ({ exch: 'NFO', tsym, qty, prc, prctyp: 'LMT', trantype, prd: 'I' });

  it('getBasketMargin posts the first leg at top level and the rest in basketlists', async () => {
    const p = client.getBasketMargin([leg('NIFTY25NOV26C22850', 130, 14.95, 'B'), leg('NIFTY25NOV26C23000', 65, 8, 'S')]);
    const req = http.expectOne(`${BASE}/GetBasketMargin`);
    expect(req.request.method).toBe('POST');
    expect(jDataOf(req.request.body)).toEqual({
      uid: 'U1', actid: 'A1',
      exch: 'NFO', tsym: 'NIFTY25NOV26C22850', qty: '130', prc: '14.95', prd: 'I', trantype: 'B', prctyp: 'LMT',
      basketlists: [{ exch: 'NFO', tsym: 'NIFTY25NOV26C23000', qty: '65', prc: '8.00', prd: 'I', trantype: 'S', prctyp: 'LMT' }],
    });
    req.flush({ stat: 'Ok', marginused: '118420.50' });
    expect(await p).toBe(118420.5);
  });

  it('getBasketMargin with one leg sends no basketlists', async () => {
    const p = client.getBasketMargin([leg('NIFTY25NOV26C22850', 65, 10, 'S')]);
    const req = http.expectOne(`${BASE}/GetBasketMargin`);
    expect(Object.keys(jDataOf(req.request.body))).not.toContain('basketlists');
    req.flush({ stat: 'Ok', marginused: '1000' });
    expect(await p).toBe(1000);
  });

  it('getBasketMargin is the basket alone: marginusedtrade (hedged) minus marginusedprev (already used on the account)', async () => {
    // Live 19 Nov 2026: marginused and marginusedtrade include the account's existing margin; marginusedprev is it.
    const p = client.getBasketMargin([leg('NIFTY25NOV26C22850', 65, 10, 'B')]);
    http.expectOne(`${BASE}/GetBasketMargin`)
      .flush({ stat: 'Ok', marginused: '756.25', marginusedtrade: '756.25', marginusedprev: '106' });
    expect(await p).toBe(650.25);
    // A spread: marginused is the plain sum of the legs; marginusedtrade is the hedged margin after the trade (live).
    const s = client.getBasketMargin([leg('NIFTY25NOV26C25600', 65, 90.15, 'B'), leg('NIFTY25NOV26C25700', 65, 57.05, 'S')]);
    http.expectOne(`${BASE}/GetBasketMargin`)
      .flush({ stat: 'Ok', marginused: '170190.08', marginusedtrade: '35487.67', marginusedprev: '106.38' });
    expect(await s).toBeCloseTo(35381.29, 2);
    // A missing or blank marginusedprev counts as nothing used yet.
    for (const prev of [undefined, '', 'n/a']) {
      const q = client.getBasketMargin([leg('NIFTY25NOV26C22850', 65, 10, 'B')]);
      http.expectOne(`${BASE}/GetBasketMargin`).flush({ stat: 'Ok', marginused: '500', ...(prev === undefined ? {} : { marginusedprev: prev }) });
      expect(await q).toBe(500);
    }
  });

  it('placeOrder sends ret DAY and remarks OC-STRATEGY and resolves norenordno', async () => {
    const p = client.placeOrder(leg('NIFTY25NOV26C22850', 65, 10, 'B'));
    const req = http.expectOne(`${BASE}/PlaceOrder`);
    expect(jDataOf(req.request.body)).toMatchObject({
      uid: 'U1', actid: 'A1', ret: 'DAY', remarks: 'OC-STRATEGY',
      exch: 'NFO', tsym: 'NIFTY25NOV26C22850', qty: '65', prc: '10.00', prd: 'I', trantype: 'B', prctyp: 'LMT',
    });
    req.flush({ stat: 'Ok', norenordno: '26110900123' });
    expect(await p).toBe('26110900123');
  });

  it('getBasketMargin without a numeric marginused rejects with "Margin not available" (never NaN)', async () => {
    for (const body of [{ stat: 'Ok' }, { stat: 'Ok', marginused: '' }, { stat: 'Ok', marginused: 'n/a' }]) {
      const p = client.getBasketMargin([leg('NIFTY25NOV26C22850', 65, 10, 'S')]);
      http.expectOne(`${BASE}/GetBasketMargin`).flush(body);
      const err = await p.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(KambalaError);
      expect((err as Error).message).toBe('Margin not available');
    }
  });

  it('placeOrder sends a protected market order as LMT with mkt_protection; GetBasketMargin leaves it out', async () => {
    const mpp: OrderLeg = { ...leg('NIFTY25NOV26C22850', 65, 157.5, 'B'), mktProtection: 5 };
    const p = client.placeOrder(mpp);
    const req = http.expectOne(`${BASE}/PlaceOrder`);
    expect(jDataOf(req.request.body)).toMatchObject({ prctyp: 'LMT', prc: '157.50', mkt_protection: '5' });
    req.flush({ stat: 'Ok', norenordno: '1' });
    await p;
    const m = client.getBasketMargin([mpp]);
    const mreq = http.expectOne(`${BASE}/GetBasketMargin`);
    expect(Object.keys(jDataOf(mreq.request.body))).not.toContain('mkt_protection');
    mreq.flush({ stat: 'Ok', marginused: '10' });
    await m;
  });

  it('placeOrder sends a market order with prc "0"; GetBasketMargin keeps its price', async () => {
    const mkt: OrderLeg = { ...leg('NIFTY25NOV26C22850', 65, 0, 'B'), prctyp: 'MKT' };
    const p = client.placeOrder(mkt);
    const req = http.expectOne(`${BASE}/PlaceOrder`);
    expect(jDataOf(req.request.body)).toMatchObject({ prctyp: 'MKT', prc: '0' });
    req.flush({ stat: 'Ok', norenordno: '1' });
    await p;
    const m = client.getBasketMargin([{ ...mkt, prc: 14.95 }]);
    const mreq = http.expectOne(`${BASE}/GetBasketMargin`);
    expect(jDataOf(mreq.request.body)).toMatchObject({ prctyp: 'MKT', prc: '14.95' });
    mreq.flush({ stat: 'Ok', marginused: '10' });
    await m;
  });

  it('placeOrder rejects with Kambala\x27s emsg', async () => {
    const p = client.placeOrder(leg('NIFTY25NOV26C22850', 65, 10, 'B'));
    http.expectOne(`${BASE}/PlaceOrder`).flush({ stat: 'Not_Ok', emsg: 'RMS: insufficient margin' });
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KambalaError);
    expect((err as Error).message).toBe('RMS: insufficient margin');
  });

  it('exchStatus posts uid only and returns the rows (Kambala answers with a bare array)', async () => {
    const p = client.exchStatus();
    const req = http.expectOne(`${BASE}/ExchStatus`);
    expect(jDataOf(req.request.body)).toEqual({ uid: 'U1' });
    req.flush([
      { stat: 'Ok', exch: 'NFO', exchstat: 'CLOSED', exchtype: 'NORMAL', description: 'The regular segment has closed' },
      { stat: 'Ok', exch: 'MCX', exchstat: 'OPEN', exchtype: 'NORMAL' },
    ]);
    expect(await p).toEqual([
      { exch: 'NFO', exchstat: 'CLOSED', exchtype: 'NORMAL' },
      { exch: 'MCX', exchstat: 'OPEN', exchtype: 'NORMAL' },
    ]);
    // Anything that is not a list of rows reads as no answer.
    const q = client.exchStatus();
    http.expectOne(`${BASE}/ExchStatus`).flush({ stat: 'Ok' });
    expect(await q).toEqual([]);
  });

  it('getIndexList sends uid/exch and returns the values', async () => {
    const p = client.getIndexList('NSE');
    const req = http.expectOne(`${BASE}/GetIndexList`);
    expect(jDataOf(req.request.body)).toEqual({ uid: 'U1', exch: 'NSE' });
    req.flush({ stat: 'Ok', values: [{ idxname: 'Nifty 50', token: '26000' }] });
    expect(await p).toEqual([{ idxname: 'Nifty 50', token: '26000' }]);
  });
});
