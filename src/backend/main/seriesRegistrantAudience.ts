import {createHmac} from 'node:crypto';
import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import type {ProviderRegistration} from '../../contracts/provider.js';
import {normalizeEmail} from '../registration/values.js';
import type {ZoomPrivateCodec} from '../providers/zoom/ZoomPrivateCodec.js';
import type {CollectedOccurrenceRegistrants} from './collectProviderRegistrants.js';

function personalLink(registration: Readonly<ProviderRegistration>, meetingId: string): URL | undefined {
  if (!registration.joinUrl) return;
  try {
    const url = new URL(registration.joinUrl);
    const token = url.searchParams.getAll('tk');
    if (url.protocol === 'https:' && /(^|\.)zoom\.us$/u.test(url.hostname) &&
        !url.username && !url.password && !url.hash && !url.port &&
        (url.pathname === '/w/' + meetingId || url.pathname === '/j/' + meetingId) &&
        token.length === 1 && token[0]) return url;
  } catch {
    return;
  }
}

/** Project one complete series roster into each date that still needs reminders. */
export function seriesRegistrantAudience(context: AuthorizedMainContext, codec: ZoomPrivateCodec,
    occurrences: readonly CollectedOccurrenceRegistrants[], targets: ReadonlySet<string>): CollectedOccurrenceRegistrants[] {
  const series = occurrences[0]?.ref;
  if (!series) return [];
  const key = codec.keyring.readKey(codec.keyring.activeKeyId);
  if (key.length !== 32) throw new TypeError('Series registry key unavailable');
  const identityScope = [context.organizationId, context.applicationId, context.environmentId, context.branchId,
    series.connectionId, series.providerSessionId];
  const seriesLinks = new Map<string, string>();
  const tokens = new Map<string, string>();
  const dateLinks = new Map<string, Map<string, string>>();
  const approved = new Set<string>();
  for (const occurrence of occurrences) {
    if (occurrence.ref.connectionId !== series.connectionId || occurrence.ref.providerSessionId !== series.providerSessionId) {
      throw new TypeError('Mixed series registrant collection');
    }
    const links = new Map<string, string>();
    for (const registration of occurrence.registrants) {
      if (registration.state !== 'approved') continue;
      const email = normalizeEmail(registration.email);
      approved.add(email);
      const url = personalLink(registration, series.providerSessionId);
      if (!url) continue;
      const token = url.searchParams.get('tk')!;
      if (tokens.has(token) && tokens.get(token) !== email) throw new TypeError('Shared personal Zoom link');
      tokens.set(token, email);
      const dateLink = links.get(email);
      if (dateLink === undefined || url.href < dateLink) links.set(email, url.href);
      const seriesLink = seriesLinks.get(email);
      if (seriesLink === undefined || url.href < seriesLink) seriesLinks.set(email, url.href);
    }
    dateLinks.set(occurrence.occurrenceId, links);
  }
  if (approved.size !== seriesLinks.size) throw new TypeError('Series registrant has no verified personal link');
  const members = [...seriesLinks].map(([email, joinUrl]) => {
    const providerRegistrantId = 'series:' + createHmac('sha256', key)
      .update(JSON.stringify(['linked.sessions.series-reminder-member.v1', ...identityScope, email])).digest('hex');
    return {email, joinUrl, providerRegistrantId};
  });
  return occurrences.filter(occurrence => targets.has(occurrence.occurrenceId)).map(occurrence => ({
    occurrenceId: occurrence.occurrenceId,
    ref: occurrence.ref,
    registrants: members.map(({email, joinUrl, providerRegistrantId}) => ({
      ref: {...occurrence.ref, providerRegistrantId},
      email,
      state: 'approved',
      joinUrl: dateLinks.get(occurrence.occurrenceId)?.get(email) ?? joinUrl,
    })),
  }));
}
