import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { inject, Injectable, InjectionToken } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import {
  ExchStatusRow, IndexListEntry, KambalaError, LinkedScripsResponse, NOREN_SESSION_CONFIG, OptionChainRow, OrderLeg, OrderStatusRow, ScripSearchResult,
  SessionExpiredError, UserDetailsResult,
} from './kambala.types';
// Shared with the dev-server proxy, so both send the same bytes (raw JSON, & % + as unicode escapes).
import { kambalaFormBody } from './kambala-form.mjs';

/**
 * Kambala REST base: the full path up to the endpoint name, e.g. `https://host/NorenWClientAPIv2`. Calls go to
 * `${base}/${endpoint}`. The standalone app uses its dev-server proxy (`/kambala-api`).
 */
// INTEGRATION: provided by TradeSmart's config or auth service (REST base URL, full path, e.g. https://host/NorenWClientAPIv2)
export const KAMBALA_REST_BASE = new InjectionToken<string>('KAMBALA_REST_BASE');

interface KambalaEnvelope {
  stat?: string;
  emsg?: string;
}

/** The REST surface the feature uses (the mock client implements exactly this). */
export type KambalaRestApi = Pick<KambalaRestClient, 'getLinkedScrips' | 'getOptionChain' | 'exchStatus' | 'searchScrip' | 'getIndexList' | 'getBasketMargin' | 'placeOrder'
  | 'orderStatus' | 'cancelOrder'
>;

/** An order leg as Kambala wants it: every value a string. */
/** A numeric string field, or NaN when missing, blank or not a number. */
function num(v: string | undefined): number {
  return typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
}

function legFields(l: OrderLeg): Record<string, string> {
  return {
    exch: l.exch, tsym: l.tsym, qty: String(l.qty), prc: l.prc.toFixed(2), prd: l.prd, trantype: l.trantype, prctyp: l.prctyp,
  };
}

const FORM = new HttpHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' });

/** Kambala's wording for a dead session or token (v1 "Session Expired", v2 "Invalid Token" / "invalid access token"). */
const SESSION_GONE = /session expired|invalid (access )?token/i;

@Injectable({ providedIn: 'root' })
export class KambalaRestClient {
  private readonly http = inject(HttpClient);
  private readonly base = inject(KAMBALA_REST_BASE);
  // INTEGRATION: uid and token come from the app's auth service: accessToken (v2: Bearer header) or susertoken (legacy: jKey)
  private readonly session = inject(NOREN_SESSION_CONFIG); // a getter: read per call

  /** UserDetails: confirms the token and gives actid / exarr. */
  userDetails(): Promise<UserDetailsResult> {
    return this.call<UserDetailsResult>('UserDetails', {});
  }

  async getIndexList(exch: string): Promise<IndexListEntry[]> {
    const res = await this.call<{ values?: IndexListEntry[] }>('GetIndexList', { exch });
    return res.values ?? [];
  }

  /** GetLinkedScrips. Kambala's "No Data" (e.g. a commodity without options) is an empty result, not an error. */
  async getLinkedScrips(exch: string, token: string): Promise<LinkedScripsResponse> {
    try {
      return await this.call<LinkedScripsResponse>('GetLinkedScrips', { exch, token });
    } catch (e) {
      if (e instanceof KambalaError && !(e instanceof SessionExpiredError) && e.message.startsWith('No Data')) {
        return { stat: 'Ok', opt_exp: [] };
      }
      throw e;
    }
  }

  async getOptionChain(exch: string, tsym: string, strprc: number, cnt: number): Promise<OptionChainRow[]> {
    const res = await this.call<{ values?: OptionChainRow[] }>('GetOptionChain', {
      tsym, exch, strprc: String(strprc), cnt: String(cnt),
    });
    return res.values ?? [];
  }

  /** SearchScrip: `exch` limits it to one exchange (e.g. 'MCX' for commodities). */
  async searchScrip(text: string, exch?: string): Promise<ScripSearchResult[]> {
    type SearchRes = {
      values?: { exch: string; tsym: string; token: string; cname?: string; symname?: string; instname?: string }[];
    };
    let res: SearchRes;
    try {
      res = await this.call<SearchRes>('SearchScrip', { stext: text, ...(exch ? { exch } : {}) });
    } catch (e) {
      // Kambala reports "No Data :" as Not_Ok when nothing matches: that is an empty result.
      if (e instanceof KambalaError && !(e instanceof SessionExpiredError) && e.message.startsWith('No Data')) {
        return [];
      }
      throw e;
    }
    return (res.values ?? []).map((v) => ({
      exch: v.exch,
      tsym: v.tsym,
      token: v.token,
      name: v.cname ?? v.symname ?? v.tsym,
      ...(v.instname ? { instname: v.instname } : {}),
    }));
  }

  /** GetBasketMargin: the first leg goes at top level, the rest in `basketlists`. Resolves `marginused`. */
  // INTEGRATION: confirm the path on TradeSmart's v2 base (the Kambala doc lists /NorenWClientTP/<name>).
  async getBasketMargin(legs: OrderLeg[]): Promise<number> {
    const [first, ...rest] = legs;
    const data: Record<string, string | object[]> = { actid: this.session().actid, ...legFields(first!) };
    if (rest.length) data['basketlists'] = rest.map(legFields);
    const res = await this.call<{ marginused?: string; marginusedtrade?: string; marginusedprev?: string }>(
      'GetBasketMargin', data);
    // Seen live 19 Nov 2026: marginused is the plain sum of the legs (no hedge); marginusedtrade is the hedged
    // margin after the trade. Both include margin already used on the account (marginusedprev), which is taken
    // off, or every leg carries it and two buys show a "hedge benefit" equal to it.
    const after = num(res.marginusedtrade);
    const margin = Number.isFinite(after) ? after : num(res.marginused);
    if (!Number.isFinite(margin)) throw new KambalaError('Margin not available');
    const prev = num(res.marginusedprev);
    return Number.isFinite(prev) ? margin - prev : margin;
  }

  /** PlaceOrder: a DAY order tagged `OC-STRATEGY`. Resolves `norenordno`; a rejection throws `KambalaError(emsg)`. */
  // INTEGRATION: confirm the path on TradeSmart's v2 base (the Kambala doc lists /NorenWClientTP/<name>).
  async placeOrder(leg: OrderLeg): Promise<string> {
    const res = await this.call<{ norenordno: string }>('PlaceOrder', {
      actid: this.session().actid, ...legFields(leg), ...(leg.prctyp === 'MKT' ? { prc: '0' } : {}),
      // A protected market order (a limit, as the platform order window sends it). INTEGRATION: confirm the field.
      ...(leg.mktProtection !== undefined ? { mkt_protection: String(leg.mktProtection) } : {}), ret: 'DAY',
      remarks: 'OC-STRATEGY',
    });
    return res.norenordno;
  }

  /**
   * ExchStatus: one row per segment and market type (live 19 Nov 2026: NFO CLOSED NORMAL after 15:40, MCX OPEN).
   * Kambala answers with a bare array; anything else reads as no answer.
   */
  // INTEGRATION: confirm the path on TradeSmart's v2 base (the Kambala doc lists /NorenWClientTP/ExchStatus).
  async exchStatus(): Promise<ExchStatusRow[]> {
    const res = await this.call<ExchStatusRow[] | object>('ExchStatus', {});
    if (!Array.isArray(res)) return [];
    return res
      .filter((r) => r && typeof r.exch === 'string' && typeof r.exchstat === 'string')
      .map((r) => ({ exch: r.exch, exchstat: r.exchstat, ...(typeof r.exchtype === 'string' ? { exchtype: r.exchtype } : {}) }));
  }

  /** SingleOrdHist: the order's latest state (the first row; the history is newest first). */
  // INTEGRATION: confirm the path on TradeSmart's v2 base (the Kambala doc lists /NorenWClientTP/SingleOrdHist).
  async orderStatus(norenordno: string): Promise<OrderStatusRow> {
    const res = await this.call<OrderStatusRow[] | { values?: OrderStatusRow[] }>('SingleOrdHist', { norenordno });
    const rows = Array.isArray(res) ? res : (res.values ?? []);
    if (!rows[0]) throw new KambalaError('Order status not available');
    return rows[0];
  }

  /** CancelOrder: cancels an open order (the rest of it, if partly filled). A refusal throws `KambalaError(emsg)`. */
  // INTEGRATION: confirm the path on TradeSmart's v2 base (the Kambala doc lists /NorenWClientTP/CancelOrder).
  async cancelOrder(norenordno: string): Promise<void> {
    await this.call<{ result?: string }>('CancelOrder', { norenordno });
  }

  /**
   * jData always carries `uid`. A v2 session (accessToken) sends `Authorization: Bearer <token>` and no jKey; a
   * legacy session (susertoken only) sends the token as `jKey`.
   */
  private call<T extends object>(endpoint: string, data: Record<string, string | object[]>): Promise<T> {
    const session = this.session();
    const jData = { uid: session.uid, ...data };
    if (session.accessToken) {
      return this.post<T>(endpoint, kambalaFormBody(jData), FORM.set('Authorization', `Bearer ${session.accessToken}`));
    }
    return this.post<T>(endpoint, kambalaFormBody(jData, session.susertoken ?? ''), FORM);
  }

  private async post<T extends object>(endpoint: string, body: string, headers: HttpHeaders): Promise<T> {
    let res: T & KambalaEnvelope;
    try {
      res = await firstValueFrom(this.http.post<T & KambalaEnvelope>(`${this.base}/${endpoint}`, body, { headers }));
    } catch (e) {
      // The v2 server (and the dev proxy) answer Not_Ok with an HTTP error status: surface Kambala's message.
      const env = e instanceof HttpErrorResponse ? (e.error as KambalaEnvelope | null) : null;
      const notOk = !!env && typeof env === 'object' && env.stat === 'Not_Ok';
      if (e instanceof HttpErrorResponse && e.status === 401) {
        throw new SessionExpiredError(notOk && env!.emsg ? env!.emsg : 'Session Expired');
      }
      if (notOk) res = env as T & KambalaEnvelope;
      else throw e;
    }
    if (res.stat === 'Not_Ok') {
      const emsg = res.emsg ?? 'Not_Ok';
      if (SESSION_GONE.test(emsg)) throw new SessionExpiredError(emsg);
      throw new KambalaError(emsg);
    }
    return res;
  }
}
