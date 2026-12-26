/**
 * The people screens read and send the snake_case names of the API: the
 * directory and a person's panel, My Profile, My Team, My Groups, the
 * organization chart, and the direct reports asked for when someone leaves.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { fakeApi, ok, page, renderPage } from '../test/renderPage';
import { MyGroups } from './MyGroups';
import { MyProfile } from './MyProfile';
import { MyTeam } from './MyTeam';
import OrgChart from './OrgChart';
import { People } from './People';

const API = '/api/v1';
const CARD = {
  id: 'p1', email: 'pat@example.test', first_name: 'Pat', last_name: 'Lee', full_name: 'Pat Lee', job_title_name: 'Engineer', department: 'Research', location: 'Calgary',
  has_media: true, has_voice_intro: true, has_video_intro: true, interest_count: 4, expertise_count: 5, is_new_joiner: true,
};
const QUIET = { ...CARD, id: 'p2', full_name: 'Sam Oak', first_name: 'Sam', last_name: 'Oak', has_voice_intro: false, has_video_intro: false, interest_count: 0, expertise_count: 0, is_new_joiner: false };

afterEach(() => { delete (window as { Audio?: unknown }).Audio; });

function peopleApi() {
  return fakeApi({
    [`GET ${API}/people`]: page([CARD, QUIET]),
    [`GET ${API}/people/new`]: page([]),
    [`GET ${API}/people/filters`]: ok({ departments: ['Research'], locations: ['Calgary'] }),
    [`GET ${API}/people/p1`]: ok({
      ...CARD, current_status: 'Travelling', start_date: '2026-12-10T12:00:00Z',
      manager: { id: 'p3', first_name: 'Max', last_name: 'Boss', email: 'max@example.test' },
      fun_facts: [{ id: 'f1', content: 'Keeps bees' }], interests: [], expertise_topics: [{ id: 'e1', topic: 'postgres', skill_level: 'expert' }],
      media: { has_voice_intro: true, has_video_intro: true, has_name_pronunciation: true },
    }),
    [`GET ${API}/people/p1/media/voice_intro`]: ok({ presigned_url: 'https://files.example.test/voice' }),
  });
}

it('the directory shows each person as a card and as a row, and sorts by start date', async () => {
  const api = peopleApi();
  const { user, container } = renderPage(<People organizationId="org-1" />);
  await screen.findByRole('heading', { name: 'Pat Lee' });
  const cards = [...container.querySelectorAll<HTMLElement>('.people-grid .person-card')];
  expect(cards.map((c) => c.textContent)).toEqual(['PLNewPat LeeEngineerResearchCalgary54', 'SOSam OakEngineerResearchCalgary']);
  expect(within(cards[0]).getByTitle('Voice intro available')).toBeInTheDocument();
  expect(within(cards[0]).getByTitle('Video intro available')).toBeInTheDocument();
  expect(within(cards[1]).queryByTitle(/intro available/)).toBeNull();

  await user.click(screen.getByTitle('List view'));
  const rows = [...container.querySelectorAll<HTMLElement>('.people-list .person-card-list')];
  expect(rows.map((r) => r.textContent)).toEqual(['PLPat LeeEngineerResearchCalgary54', 'SOSam OakEngineerResearchCalgary']);
  expect([...rows[0].querySelectorAll('[title]')].map((e) => e.getAttribute('title'))).toEqual(['New Joiner', 'Has voice intro', 'Has video intro', '5 expertise topics', '4 interests']);
  expect(rows[1].querySelectorAll('[title]')).toHaveLength(0);

  await user.click(screen.getByRole('button', { name: /Filters/ }));
  await user.selectOptions(screen.getByDisplayValue('Name (A-Z)'), 'Start Date');
  await waitFor(() => expect(api.calls.at(-1)!.url).toBe(`${API}/people?limit=20&sort_by=start_date`));
});

it('a picture is described by the person\'s full name', async () => {
  const photo_url = 'https://files.example.test/pat';
  fakeApi({
    [`GET ${API}/people`]: page([{ ...CARD, photo_url }]), [`GET ${API}/people/new`]: page([]), [`GET ${API}/people/filters`]: ok({ departments: [], locations: [] }),
    [`GET ${API}/people/p1`]: ok({ ...CARD, photo_url }),
  });
  const { user, container } = renderPage(<People organizationId="org-1" />);
  await user.click(await screen.findByRole('img', { name: 'Pat Lee' }));
  await waitFor(() => expect(container.ownerDocument.querySelector('.person-slideout img')).toHaveAttribute('alt', 'Pat Lee'));
  await user.click(screen.getByTitle('List view'));
  expect(container.querySelector('.people-list img')).toHaveAttribute('alt', 'Pat Lee');
});

it('a person\'s panel shows what they shared and plays their recording', async () => {
  const played: string[] = [];
  (window as { Audio?: unknown }).Audio = vi.fn(function (this: Record<string, unknown>, src: string) {
    Object.assign(this, { play: () => { played.push(src); }, pause: () => undefined });
  });
  peopleApi();
  const { user } = renderPage(<People organizationId="org-1" />);
  await user.click(await screen.findByRole('heading', { name: 'Pat Lee' }));
  const panel = (await screen.findByText('Travelling')).closest<HTMLElement>('.person-slideout')!;
  expect(within(panel).getByRole('heading', { name: 'Pat Lee' })).toBeInTheDocument();
  expect(panel.querySelector('.profile-avatar-placeholder')).toHaveTextContent(/^PL$/);
  expect(panel.querySelector('.new-joiner-badge')).toBeInTheDocument();
  expect(within(panel).getByText('Joined Dec 10, 2026')).toBeInTheDocument();
  expect(panel.querySelector('.manager-avatar')).toHaveTextContent(/^MB$/);
  expect(within(panel).getByText('Max Boss')).toBeInTheDocument();
  expect(panel.querySelector('.expertise-tag')).toHaveTextContent(/^postgresexpert$/);
  expect(within(panel).getByTitle('Hear name pronunciation')).toBeInTheDocument();
  expect(within(panel).getByTitle('Watch video intro')).toBeInTheDocument();
  await user.click(within(panel).getByTitle('Listen to voice intro'));
  await waitFor(() => expect(played).toEqual(['https://files.example.test/voice']));
  await user.click(within(panel).getByRole('button', { name: 'About' }));
  expect(within(panel).getByText('Keeps bees')).toBeInTheDocument();
});

const PROFILE = {
  id: 'p1', email: 'pat@example.test', first_name: 'Pat', last_name: 'Lee', bio: 'b', pronouns: 'they', professional_designation: 'PhD', current_status: 'Travelling',
  mobile_phone: '1', work_phone: '2', timezone: '', preferred_language: 'fr', profile_completeness: 71,
};

it('My Profile shows what is stored and saves each field under its name', async () => {
  const api = fakeApi({
    [`GET ${API}/me/profile`]: ok({
      profile: PROFILE, fun_facts: [{ id: 'f1', content: 'Keeps bees' }], interests: [], expertise_topics: [{ id: 'e1', topic: 'postgres', skill_level: null }],
      media: {
        voice_intro: { presigned_url: 'https://files.example.test/voice', duration_seconds: 9 }, video_intro: { presigned_url: 'https://files.example.test/video', duration_seconds: 42 },
        name_pronunciation: { presigned_url: 'https://files.example.test/name', duration_seconds: 4 },
      }, visibility: {},
    }),
    [`PUT ${API}/me/profile`]: ok({ updated: true }),
    [`POST ${API}/me/expertise`]: ok({ id: 'e2', topic: 'sql', skill_level: null }, 201),
  });
  const { user, container } = renderPage(<MyProfile organizationId="org-1" />);
  await screen.findByRole('heading', { name: 'Pat Lee' });
  expect(screen.getByText('71%')).toBeInTheDocument();
  expect(container.querySelector<HTMLElement>('[style*="--progress"]')!.style.getPropertyValue('--progress')).toBe('71%');
  const changed = { first_name: ['Pat', 'Ada'], last_name: ['Lee', 'Byron'], professional_designation: ['PhD', 'CPA'], current_status: ['Travelling', 'In'] };
  for (const [from, to] of Object.values(changed)) {
    const box = screen.getByDisplayValue(from);
    await user.clear(box);
    await user.type(box, to);
  }
  const language = container.querySelector<HTMLSelectElement>('select option[value="fr"]')!.closest('select')!;
  expect(language).toHaveValue('fr');
  await user.selectOptions(language, 'es');
  await user.click(screen.getByRole('button', { name: /Save/ }));
  await waitFor(() => expect(api.calls.find((c) => c.method === 'PUT')?.body).toEqual({
    first_name: 'Ada', last_name: 'Byron', bio: 'b', pronouns: 'they', professional_designation: 'CPA', current_status: 'In', mobile_phone: '1', work_phone: '2', timezone: '', preferred_language: 'es',
  }));
  await screen.findByText('Profile saved');
  await user.click(await screen.findByRole('button', { name: /Fun Facts/ }));
  expect(await screen.findByText('Keeps bees')).toBeInTheDocument();
  expect(screen.getByText('postgres')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Voice & Video' }));
  await waitFor(() => expect(container.querySelector('video')).toHaveAttribute('src', 'https://files.example.test/video'));
  expect(container).toHaveTextContent('42s');
  expect(container).toHaveTextContent('0:09');
  expect(container).toHaveTextContent('0:04');
});

it('My Team and My Groups show the people and the groups', async () => {
  const mate = (id: string, first_name: string, last_name: string) => ({ id, first_name, last_name, email: `${id}@example.test` });
  fakeApi({
    [`GET ${API}/me/team`]: ok({ manager: mate('m', 'Max', 'Boss'), peers: [mate('s', 'Sam', 'Oak')], direct_reports: [mate('p', 'Pat', 'Lee'), mate('q', 'Quy', 'Vo')] }),
    [`GET ${API}/me/groups`]: page([
      { id: 'g1', name: 'Everyone', source: 'google_workspace', role: 'member', membership_source: 'dynamic', member_count: 12, external_url: 'https://groups.example.test/all' },
      { id: 'g2', name: 'Chess', source: 'helios', role: 'member', membership_source: 'assigned', member_count: 1, external_url: null },
    ]),
  });
  const team = renderPage(<MyTeam organizationId="org-1" />);
  expect(await screen.findByRole('heading', { name: 'Pat Lee' })).toBeInTheDocument();
  expect([...team.container.querySelectorAll('.member-name')].map((e) => e.textContent)).toEqual(['Max Boss', 'Sam Oak', 'Pat Lee', 'Quy Vo']);
  expect([...team.container.querySelectorAll('.member-avatar-placeholder')].map((e) => e.textContent)).toEqual(['MB', 'SO', 'PL', 'QV']);
  expect([...team.container.querySelectorAll('.section-count')].map((e) => e.textContent)).toEqual(['1', '1', '2']);
  team.unmount();

  const groups = renderPage(<MyGroups organizationId="org-1" />);
  await screen.findByRole('heading', { name: 'Everyone' });
  const cards = [...groups.container.querySelectorAll<HTMLElement>('.group-card')];
  expect(cards.map((c) => c.querySelector('.group-member-count')!.textContent!.trim())).toEqual(['12 members', '1 member']);
  expect(cards.map((c) => c.querySelector('.group-type.dynamic') !== null)).toEqual([true, false]);
  expect(cards.map((c) => c.querySelector('a[target="_blank"]')?.getAttribute('href'))).toEqual(['https://groups.example.test/all', undefined]);
});

const node = (person_id: string, name: string, direct_reports: object[] = [], level = 0) => ({
  person_id, name, email: `${person_id}@example.test`, job_title_name: 'Engineer', department: 'Research', photo_url: null, reports_to_id: null, level, direct_reports, total_reports: 0,
});
const CHART = {
  root: node('max', 'Max Boss', [node('pat', 'Pat Lee', [node('sam', 'Sam Oak', [node('quy', 'Quy Vo', [], 3)], 2)], 1)]),
  orphans: [node('ada', 'Ada Byron')], stats: { person_count: 4, max_depth: 4, avg_span: 1.4 },
};

it('the organization chart draws the tree, opens and closes it, and lists the people', async () => {
  // jsdom lays nothing out: give the tree a size to be drawn in.
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ width: 800, height: 600 } as DOMRect);
  for (const side of ['width', 'height']) {
    Object.defineProperty(SVGSVGElement.prototype, side, { configurable: true, get: () => ({ baseVal: { value: 800 } }) });
  }
  fakeApi({ [`GET ${API}/organization/org-chart`]: ok(CHART) });
  const { user, container } = renderPage(<OrgChart />);
  await screen.findByText('4 levels');
  expect(screen.getByText('1 avg. reports')).toBeInTheDocument();
  expect(screen.getByText('Users Without Valid Manager (1)')).toBeInTheDocument();
  expect(screen.getByText('Ada Byron')).toBeInTheDocument();
  const drawn = () => ['Max Boss', 'Pat Lee', 'Sam Oak', 'Quy Vo'].filter((name) => container.querySelector('.org-chart-tree svg')!.textContent!.includes(name));
  await waitFor(() => expect(drawn()).toEqual(['Max Boss', 'Pat Lee', 'Sam Oak']));
  expect(container.querySelector('.org-chart-tree svg')).toHaveTextContent('1 reports');
  // Each card says who it is by its first drawn text; a click on it selects
  // that person, and the round button beside it opens or closes the branch.
  const branch = (name: string) => [...container.querySelectorAll<SVGGElement>('.org-chart-tree .node')].find((n) => n.textContent!.includes(name))!;
  const look = (name: string) => { const { fill, stroke, strokeWidth } = branch(name).querySelector('rect')!.style; return [fill, stroke, strokeWidth]; };
  const plain = look('Pat Lee');
  fireEvent.click(branch('Pat Lee').querySelector('rect')!);
  await waitFor(() => expect(look('Pat Lee')[0]).not.toBe(plain[0]));
  expect(look('Pat Lee').map((value, i) => value !== plain[i])).toEqual([true, true, true]);
  expect(look('Max Boss')).toEqual(plain);
  expect(['Pat Lee', 'Sam Oak'].map((name) => /[+\u2212]/.exec(branch(name).textContent!)?.[0])).toEqual(['\u2212', '+']);
  fireEvent.click(branch('Pat Lee').querySelector('[data-toggle]')!);
  await waitFor(() => expect(drawn()).toEqual(['Max Boss', 'Pat Lee']));
  fireEvent.click(branch('Pat Lee').querySelector('[data-toggle]')!);
  await waitFor(() => expect(drawn()).toEqual(['Max Boss', 'Pat Lee', 'Sam Oak']));
  await user.click(screen.getByTitle(/Expand all/i));
  await waitFor(() => expect(drawn()).toHaveLength(4));
  await user.click(screen.getByTitle(/Collapse all/i));
  await waitFor(() => expect(drawn()).toEqual(['Max Boss', 'Pat Lee']));
  await user.click(screen.getByTitle(/next level/i));
  await waitFor(() => expect(drawn()).toEqual(['Max Boss', 'Pat Lee', 'Sam Oak']));

  await user.click(screen.getByTitle(/List/i));
  const row = (name: string) => [...container.querySelectorAll<HTMLElement>('.org-list-row')].find((r) => r.querySelector('.row-name')!.textContent === name)!;
  await waitFor(() => expect(row('Pat Lee')).toHaveTextContent('Reports to Max Boss'));
  expect(row('Pat Lee')).toHaveTextContent('1 direct report');
  await user.click(row('Pat Lee'));
  expect(row('Pat Lee')).toHaveClass('selected');
  expect(row('Sam Oak')).not.toHaveClass('selected');

  await user.click(screen.getByTitle(/Card/i));
  const card = (name: string) => screen.getByRole('heading', { name }).closest<HTMLElement>('.org-card')!;
  expect(card('Pat Lee')).toHaveTextContent('1 direct reports');
  expect(card('Quy Vo')).not.toHaveTextContent('direct reports');
  await user.click(card('Quy Vo'));
  expect(card('Quy Vo')).toHaveClass('selected');
  await user.type(screen.getByPlaceholderText('Search employees...'), 'quy');
  await waitFor(() => expect([...container.querySelectorAll('.org-card')].length).toBeGreaterThan(0));
  expect(card('Quy Vo')).toHaveClass('highlighted');
});

it('an empty chart says why', async () => {
  fakeApi({ [`GET ${API}/organization/org-chart`]: ok({ ...CHART, is_empty: true, message: 'No users found.' }) });
  renderPage(<OrgChart />);
  expect(await screen.findByText('No users found.')).toBeInTheDocument();
});
