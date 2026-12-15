/**
 * Small built-in word lists for the seed data generator (seed.ts). Offline and deliberately short:
 * the goal is data that reads naturally in a local database, not statistical realism. Every value
 * is fictional; contact data uses reserved ranges (example.com / .org / .net, +1 555-01xx phone
 * numbers, documentation IP ranges) so nothing generated can reach a real person or host.
 *
 * A few names carry accents or apostrophes on purpose: seeded data should exercise Unicode and
 * quote escaping in the application the way real data would.
 */

const list = (s: string): readonly string[] => s.trim().split(/\s*\|\s*/);

export const FIRST_NAMES = list(`
  Olivia | Liam | Emma | Noah | Ava | Mateo | Sophia | Lucas | Mia | Ethan | Amelia | James | Harper | Benjamin |
  Evelyn | Elijah | Aria | Henry | Chloé | Sebastián | Zoë | Jack | Layla | Owen | Nora | Daniel | Priya | Arjun |
  Aiko | Kenji | Fatima | Omar | Ingrid | Søren | Amara | Kwame | Lucía | Diego | Hannah | Samuel | Grace | Isaac |
  Leah | Gabriel | Maya | Julian | Elena | Hugo | Clara | Felix | Naomi | Theo | Ruby | Leo | Iris | Adrian | Ana | Ravi
`);

export const LAST_NAMES = list(`
  Smith | Johnson | Garcia | Martinez | Brown | Lee | Walker | Hall | Allen | Young | King | Wright | Lopez | Hill |
  Scott | Green | Adams | Baker | Nelson | Carter | Mitchell | Perez | Roberts | Turner | Phillips | Campbell | Parker |
  Evans | Edwards | Collins | O'Brien | D'Angelo | Nakamura | Tanaka | Kowalski | Novak | Müller | Schmidt | Rossi |
  Bianchi | Dubois | Laurent | Fernández | Silva | Santos | Okafor | Mensah | Haddad | Khan | Patel | Sharma | Nguyen |
  Kim | Park | Chen | Wang | Larsen | Johansson | Andersen | Murphy
`);

export const CITIES = list(`
  Springfield | Riverside | Fairview | Greenville | Madison | Franklin | Clinton | Georgetown | Salem | Arlington |
  Ashland | Oakland | Burlington | Milton | Newport | Kingston | Dover | Lakewood | Bristol | Hudson | Lisbon |
  Porto | Lyon | Utrecht | Leeds | Osaka | Melbourne | Toronto | Austin | Denver
`);

/** `[name, ISO 3166-1 alpha-2, alpha-3]`. */
export const COUNTRIES: readonly (readonly [string, string, string])[] = [
  ['United States', 'US', 'USA'],
  ['Canada', 'CA', 'CAN'],
  ['United Kingdom', 'GB', 'GBR'],
  ['Germany', 'DE', 'DEU'],
  ['France', 'FR', 'FRA'],
  ['Spain', 'ES', 'ESP'],
  ['Italy', 'IT', 'ITA'],
  ['Portugal', 'PT', 'PRT'],
  ['Netherlands', 'NL', 'NLD'],
  ['Sweden', 'SE', 'SWE'],
  ['Norway', 'NO', 'NOR'],
  ['Poland', 'PL', 'POL'],
  ['Japan', 'JP', 'JPN'],
  ['South Korea', 'KR', 'KOR'],
  ['India', 'IN', 'IND'],
  ['Brazil', 'BR', 'BRA'],
  ['Mexico', 'MX', 'MEX'],
  ['Argentina', 'AR', 'ARG'],
  ['Australia', 'AU', 'AUS'],
  ['New Zealand', 'NZ', 'NZL'],
  ['Nigeria', 'NG', 'NGA'],
  ['Kenya', 'KE', 'KEN'],
  ['Ghana', 'GH', 'GHA'],
  ['Ireland', 'IE', 'IRL'],
];

export const STATES = list(`
  California | Texas | New York | Florida | Illinois | Ohio | Georgia | Washington | Oregon | Colorado | Arizona |
  Massachusetts | Virginia | Michigan | Minnesota
`);

export const STREETS = list(`
  Maple | Oak | Pine | Cedar | Elm | Willow | Birch | Lake | Hill | Park | River | Sunset | Meadow | Forest |
  Highland | Main | Church | Mill | Spring | Valley
`);

export const STREET_SUFFIXES = list('Street | Avenue | Road | Lane | Drive | Way | Boulevard | Court | Place');

export const COMPANY_WORDS = list(`
  Acme | Globex | Initech | Umbrella | Stark | Wayne | Hooli | Vandelay | Soylent | Cyberdyne | Northwind | Contoso |
  Fabrikam | Tailspin | Wingtip | Bluebird | Redwood | Silverline | Brightside | Lumen | Nimbus | Quartz | Summit | Harbor
`);

export const COMPANY_SUFFIXES = list('Labs | Inc. | Group | Co. | Systems | Studio | Partners | Works | Ltd | Collective');

export const PRODUCT_ADJECTIVES = list(`
  Ergonomic | Rustic | Sleek | Compact | Durable | Handcrafted | Lightweight | Portable | Smart | Vintage | Modern |
  Classic | Premium | Eco | Deluxe | Wireless | Organic | Refined | Practical | Cozy
`);

export const PRODUCT_NOUNS = list(`
  Chair | Lamp | Backpack | Keyboard | Mug | Notebook | Bottle | Jacket | Speaker | Wallet | Blanket | Headphones |
  Desk | Watch | Kettle | Sneakers | Umbrella | Planter | Camera | Bicycle | Tent | Pillow | Scarf | Monitor | Toaster
`);

/** Plain English words for lorem-like sentences that still read as text. */
export const LOREM = list(`
  the | a | quick | small | bright | quiet | every | after | before | during | with | without | under | over | into |
  team | project | update | review | idea | plan | report | feature | release | customer | order | invoice | meeting |
  morning | evening | week | garden | river | city | market | coffee | book | story | journey | weather | music |
  simple | careful | friendly | early | late | clear | warm | fresh | steady | gentle | open | local | final | new |
  improves | brings | shows | needs | keeps | finds | makes | helps | builds | shares | starts | follows | supports |
  really | almost | always | often | soon | together | again | perhaps | finally | already | still | also |
  and | but | so | because | while | although | then | when | where | which | that | this | our | their | some
`);

export const TAG_WORDS = list(`
  news | travel | design | food | music | sports | science | health | finance | education | gaming | fashion |
  photography | nature | business | culture | history | movies | books | art | coding | fitness | pets | garden |
  diy | parenting | startups | security | data | cloud | mobile | web | ai | climate | space | cars | home | events
`);

export const DEPARTMENTS = list(`
  Engineering | Sales | Marketing | Finance | Customer Support | Operations | Legal | Design | Human Resources |
  Research | Product | Data | Security | Procurement | Facilities
`);

export const JOB_TITLES = list(`
  Software Engineer | Product Manager | Designer | Data Analyst | Account Executive | Support Specialist |
  Marketing Manager | Operations Lead | QA Engineer | Technical Writer | Sales Associate | HR Coordinator |
  Finance Manager | Project Coordinator | Customer Success Manager
`);

export const STATUS_WORDS = list('active | pending | inactive | archived');
export const ORDER_STATUS_WORDS = list('pending | paid | shipped | delivered | cancelled | refunded');
export const TYPE_WORDS = list('standard | premium | basic');
export const ROLE_WORDS = list('member | admin | editor | viewer | owner');
export const PRIORITY_WORDS = list('low | medium | high | urgent');
export const PLAN_WORDS = list('free | pro | team | enterprise');
export const GENDER_WORDS = list('female | male | non-binary | undisclosed');
export const CURRENCIES = list('USD | EUR | GBP | JPY | CAD | AUD | INR | BRL');
export const LOCALES = list('en | en-US | en-GB | fr | de | es | pt-BR | ja');
export const LANGUAGES = list('en | fr | de | es | pt | ja | it | nl');
export const TIMEZONES = list(`
  UTC | America/New_York | America/Chicago | America/Los_Angeles | Europe/London | Europe/Berlin | Europe/Paris |
  Asia/Tokyo | Asia/Kolkata | Australia/Sydney | America/Sao_Paulo
`);
export const MIME_TYPES = list('image/png | image/jpeg | application/pdf | text/plain | text/csv | application/json');
export const FILE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/json': 'json',
};
export const USER_AGENTS = list(`
  Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 |
  Mozilla/5.0 (Macintosh; Intel Mac OS X 14_2) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15 |
  Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0
`);

/** Reserved for documentation (RFC 2606): never resolve to a real mailbox or site. */
export const EMAIL_DOMAINS = ['example.com', 'example.org', 'example.net'] as const;

/** IPv4 documentation ranges (RFC 5737). */
export const IP_PREFIXES = ['192.0.2', '198.51.100', '203.0.113'] as const;
