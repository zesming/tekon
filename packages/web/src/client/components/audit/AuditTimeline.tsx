import type { ApiAuditEvent } from '../../../shared/api-types.js';

// ---------------------------------------------------------------------------
// AuditTimeline — vertical timeline with chain dots and connecting lines
// ---------------------------------------------------------------------------

interface AuditTimelineProps {
  events: ApiAuditEvent[];
  selectedEventId?: string;
}

/** Format an ISO timestamp to a short time string like "14:32:18". */
function formatTime(isoDate: string): string {
  const date = new Date(isoDate);
  return date.toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/** Format the payload into a compact string for display. */
function formatPayload(payload: Record<string, unknown>): string {
  return Object.entries(payload)
    .slice(0, 3)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(' ');
}

export function AuditTimeline({ events, selectedEventId }: AuditTimelineProps) {
  return (
    <div className="audit-list">
      {events.map((event) => (
        <div key={event.id} id={`audit-${event.id}`} className="audit-item" tabIndex={event.id === selectedEventId ? -1 : undefined}>
          <div className="audit-chain" />
          <div className="audit-type">
            {event.type}
            {event.principalKind ? (
              <span
                className="badge badge-sm"
                style={{ marginLeft: 6, fontSize: 11, opacity: 0.85 }}
                title={event.principalId ?? undefined}
              >
                {event.principalKind}
                {event.principalId ? `:${event.principalId.slice(0, 14)}` : ''}
              </span>
            ) : null}
          </div>
          <div className="audit-payload">{formatPayload(event.payload)}</div>
          <div className="audit-time">{formatTime(event.createdAt)}</div>
          {event.id === selectedEventId ? (
            <div className="audit-event-detail">
              <code>{event.id}</code>
              <pre>{JSON.stringify(event.payload, null, 2)}</pre>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}
