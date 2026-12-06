/**
 * What the API Relay card says about the relay's state.
 *
 * The state comes from the backend (`state` on GET/PUT
 * /organization/relay/config, derived in services/relay/enforce.ts next to the
 * code that applies it). The card does not work it out again from the
 * switches; it only puts words to it.
 */

/** The three states the backend reports. */
export type RelayState = 'off' | 'refusing' | 'enforcing';

export interface RelayStatus {
  /** CSS modifier on the status line. */
  tone: RelayState | 'unknown';
  text: string;
}

const STATUS: Record<RelayState, string> = {
  off:
    'Enforcement is off. Requests to the Google API proxy pass through for administrators only. ' +
    'Nobody else can use the proxy.',
  refusing:
    'Enforcement is on and the relay is off: every request to the Google API proxy is refused, ' +
    "including an administrator's. Turn on \"Relay enabled\" to let the allow rules below pass.",
  enforcing:
    'Enforcement is on: only requests that match an allow rule below pass. Everything else is refused.',
};

export function relayStatus(state: string | null | undefined): RelayStatus {
  if (state === 'off' || state === 'refusing' || state === 'enforcing') {
    return { tone: state, text: STATUS[state] };
  }
  // A state this build does not know. Say so; do not guess which way the
  // proxy is behaving.
  return { tone: 'unknown', text: "The relay's current state could not be read. Refresh to try again." };
}
