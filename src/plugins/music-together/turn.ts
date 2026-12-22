const defaults: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  {
    urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'],
    username: 'peerjs',
    credential: 'peerjsp',
  },
  {
    urls: 'stun:freestun.net:3478',
  },
  {
    urls: 'turn:freestun.net:3478',
    username: 'free',
    credential: 'free',
  },
];

export function iceServers(turn?: RTCIceServer) {
  if (!turn) return defaults;
  return [
    ...defaults.filter(
      ({ urls }) => typeof urls === 'string' && urls.startsWith('stun:'),
    ),
    turn,
  ];
}

export function validTurnUrl(value: string) {
  const match =
    /^turns?:(\[[a-fA-F0-9:.]+\]|[a-zA-Z0-9.-]+)(?::(\d{1,5}))?(?:\?transport=(?:tcp|udp))?$/.exec(
      value,
    );
  if (!match || (match[2] && (+match[2] < 1 || +match[2] > 65535)))
    return false;
  return (
    URL.canParse('https://' + match[1]) &&
    !match[1].includes('..') &&
    match[1] !== '.'
  );
}
