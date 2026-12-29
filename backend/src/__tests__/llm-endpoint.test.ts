import { describe, it, expect, jest } from '@jest/globals';
import {
  validateLlmEndpoint,
  LlmEndpointError,
  chatBaseUrl,
  checkLlmEndpoint,
  isAllowedAddress,
} from '../lib/llm-endpoint.js';

describe('validateLlmEndpoint', () => {
  it.each([
    ['http://localhost:11434/v1', 'http://localhost:11434/v1'],
    ['http://192.168.1.20:11434/v1/', 'http://192.168.1.20:11434/v1'],
    ['http://127.0.0.1:11434', 'http://127.0.0.1:11434'],
    ['https://10.0.0.5/v1', 'https://10.0.0.5/v1'],
    ['http://172.16.4.4:8000/v1', 'http://172.16.4.4:8000/v1'],
    ['http://[::1]:11434/v1', 'http://[::1]:11434/v1'],
    ['http://[fd12:3456:789a::5]:11434/v1', 'http://[fd12:3456:789a::5]:11434/v1'],
    ['http://ollama:11434/v1', 'http://ollama:11434/v1'],
    ['http://metadata.example.com/v1', 'http://metadata.example.com/v1'],
    ['https://api.openai.com/v1', 'https://api.openai.com/v1'],
    ['  https://llm.example.com  ', 'https://llm.example.com'],
  ])('accepts %s', (raw, expected) => {
    expect(validateLlmEndpoint(raw)).toBe(expected);
  });

  it('drops query strings and fragments', () => {
    expect(validateLlmEndpoint('http://localhost:11434/v1?x=1#y')).toBe('http://localhost:11434/v1');
  });

  it.each([
    ['', 'required'],
    ['not a url', 'valid URL'],
    ['file:///etc/passwd', 'http or https'],
    ['ftp://host/x', 'http or https'],
    ['http://user:pass@host/v1', 'credentials'],
    ['http://169.254.169.254/latest/meta-data', 'not allowed'],
    ['http://[fe80::1]/v1', 'not allowed'],
    ['http://metadata.google.internal/computeMetadata/v1', 'not allowed'],
    ['http://metadata.google.internal./v1', 'not allowed'],
    ['http://METADATA.google.internal/v1', 'not allowed'],
    ['http://metadata/v1', 'not allowed'],
    ['http://instance-data../v1', 'not allowed'],
    ['http://mail.example.com:25/v1', 'another kind of service'],
  ])('rejects %s', (raw, message) => {
    expect(() => validateLlmEndpoint(raw)).toThrow(LlmEndpointError);
    expect(() => validateLlmEndpoint(raw)).toThrow(new RegExp(message));
  });

  it('rejects non-strings', () => {
    expect(() => validateLlmEndpoint(undefined)).toThrow(LlmEndpointError);
    expect(() => validateLlmEndpoint(42)).toThrow(LlmEndpointError);
  });
});

describe('chatBaseUrl', () => {
  it.each([
    ['http://localhost:11434', 'http://localhost:11434/v1'],
    ['http://192.168.1.20:11434/', 'http://192.168.1.20:11434/v1'],
  ])('adds /v1 to an address with no path: %s', (raw, expected) => {
    expect(chatBaseUrl(validateLlmEndpoint(raw))).toBe(expected);
  });

  it.each([
    ['http://localhost:11434/v1', 'http://localhost:11434/v1'],
    ['https://api.openai.com/v1', 'https://api.openai.com/v1'],
    ['https://gateway.example.com/openai/deployments/x', 'https://gateway.example.com/openai/deployments/x'],
  ])('leaves an address with a path alone: %s', (raw, expected) => {
    expect(chatBaseUrl(validateLlmEndpoint(raw))).toBe(expected);
  });
});

/** Every way one address that is not allowed can be written in a URL. */
describe('the forms an address can be written in', () => {
  it.each([
    '169.254.169.254', '169.254.169.254.', '169.254.0.1', '2852039166', '0xa9fea9fe', '0xA9.0xFE.0xA9.0xFE', '0251.0376.0251.0376',
    '0251.254.0xa9.254', '169.254.43518', '169.16689662', '%31%36%39.254.169.254', '\uff11\uff16\uff19.254.169.254',
    '[::ffff:169.254.169.254]', '[::ffff:a9fe:a9fe]', '[0:0:0:0:0:ffff:a9fe:a9fe]', '[::ffff:0:a9fe:a9fe]', '[::169.254.169.254]', '[::a9fe:a9fe]',
    '[64:ff9b::169.254.169.254]', '[64:ff9b::a9fe:a9fe]', '[64:ff9b:1::a9fe:a9fe]', '[64:ff9b:1:a9fe:a9:fe00::]', '[2002:a9fe:a9fe::1]',
    '[fe80::1]', '[FEBF::1]', '[fd00:ec2::254]', '[fd00:0ec2:0:0:0:0:0:254]', '[fd00:ec2::23]', '[fd00:ec2:1::1]', '[fd00:a9fe:a9fe::1]', '[fd20:ce::254]', '[fd00:42::42]', '[fd00:c1::a9fe:a9fe]',
    '100.100.100.200', '1684301000', '[::ffff:100.100.100.200]', '[64:ff9b::6464:64c8]',
    '168.63.129.16', '2822734096', '[::ffff:168.63.129.16]', '[64:ff9b::168.63.129.16]', '192.0.0.192',
  ])('%s is refused', (host) => {
    expect(() => validateLlmEndpoint(`http://${host}/v1`)).toThrow(LlmEndpointError);
    expect(() => validateLlmEndpoint(`https://${host}:8443/v1`)).toThrow(/not allowed/);
  });
});

describe('isAllowedAddress, for what a name resolves to', () => {
  it.each(['127.0.0.1', '127.0.0.53', '::1', '10.0.0.5', '172.31.0.9', '192.168.1.20', '100.64.0.7', '100.100.100.201', '169.253.255.255', '169.255.0.0',
    'fd12:3456:789a::5', 'fd12::1%eth0', 'fd00:a9fe:a9fe::2', 'fd00:a9fe::1', 'fd00:ec3::254', 'fd00::1', '::ffff:192.168.1.20', '64:ff9b::c0a8:114', '203.0.113.9', '2001:db8::1', 'fec0::1'])('%s is allowed', (address) => {
    expect(isAllowedAddress(address)).toBe(true);
  });
  it.each(['169.254.169.254', '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe', 'fe80::1%eth0', 'fd00:ec2::254', '100.100.100.200', '168.63.129.16', 'not an address', ''])(
    '%s is not', (address) => {
      expect(isAllowedAddress(address)).toBe(false);
    });
});

describe('checkLlmEndpoint, when the settings are saved', () => {
  const at = (...addresses: string[]) => async () => addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  it('accepts a name on the local network', async () => {
    expect(await checkLlmEndpoint('http://ollama.lan:11434/v1/', at('192.168.1.20', 'fd12::1'))).toBe('http://ollama.lan:11434/v1');
  });
  it('refuses a name when any address it resolves to is not allowed', async () => {
    await expect(checkLlmEndpoint('http://models.example.test/v1', at('192.168.1.20', '::ffff:169.254.169.254'))).rejects.toThrow(
      /^models\.example\.test resolves to an address that is not allowed\./);
  });
  it('accepts a name that does not resolve now: every use checks it again', async () => {
    expect(await checkLlmEndpoint('http://models.example.test/v1', async () => { throw new Error('ENOTFOUND'); })).toBe('http://models.example.test/v1');
  });
  it('does not wait for a lookup that hangs', async () => {
    jest.useFakeTimers();
    try {
      const saved = checkLlmEndpoint('http://models.example.test/v1', () => new Promise(() => {}));
      jest.advanceTimersByTime(5_000);
      expect(await saved).toBe('http://models.example.test/v1');
    } finally {
      jest.useRealTimers();
    }
  });
});
