# IES Lens Partner API — plain-English overview

For IES staff who oversee, describe or approve the Partner API. Each section can
be copied into a memo on its own. The Partner API is built but **switched off**.
No partner can use it today.

## At a glance

| Question | Answer |
|---|---|
| What is it? | A controlled way for approved outside companies to show pieces of IES standards inside their own software. |
| Who can use it? | Only companies that IES staff set up and give a key (a long secret password for software). |
| What can they get? | Catalogue details, section outlines, definitions, recommended illuminance values and short text excerpts, as their agreement allows. |
| What can they not get? | Full documents, PDFs, superseded editions, member or customer data, bulk downloads, AI-written answers. |
| What limits copying? | Caps on how many requests a partner can make, and on how many new illuminance values and text excerpts it can receive. |
| Can IES cut a partner off? | Yes. Staff can suspend a partner or cancel a key, and it applies to the next request. |
| What does IES see? | Usage, alerts and a monthly usage statement. The statement has counts, not prices. |
| What is undecided? | Prices, licence terms, which standards are excluded, who handles alerts, support contact. |
| Status | Built. Switched off. Not launched. |

## What the Partner API is

The IES Lens Partner API lets approved companies bring selected content from IES
standards into their own software. An API (application programming interface) is
a way for one computer system to ask another for information. A partner's system
sends a question, such as a search for the recommended light level in a kind of
room, and IES Lens sends back a short, structured answer with its source.

IES decides who gets access, what kinds of content each partner may receive and
how much. Every successful answer carries IES attribution and licence terms. The system
records usage, warns staff about unusual patterns and caps how many new
illuminance values and text excerpts each partner can accumulate. It does not hand over documents, and it does not
include AI-written answers in this first version.

## Who it is for and example uses

It is for organizations that build software or digital services and have an
agreement with IES. It is not for individual members, who use IES Lens and the
IES Lighting Library (where IES standards are read online) directly.

The examples below are **illustrations only**. None is a signed or proposed deal.

- A lighting-design software vendor shows the IES recommended illuminance for a
  room type, with a link back to the standard in the IES Lighting Library.
  Illuminance is the amount of light falling on a surface, measured in lux or
  footcandles.
- A lighting calculator shows the recommended value next to the value a designer
  has calculated, with the source.
- A specification tool shows which current IES standard covers a topic, and links
  to it.
- A training or reference product shows the IES definition of a lighting term,
  with a citation.

A link into the Lighting Library does not give anyone reading access. The
Library's own access rules still apply.

## What partners can get

IES chooses the data groups for each partner. A new partner starts with the
catalogue only. IES can also restrict a partner to named standards or
collections.

**Staff note:** if both of those lists are left blank, the partner is licensed
for all current standards, including ones published later (apart from any on
IES's exclusion list).

The sensitivity ratings below are a plain-language judgement about how much of
the value of a standard each group exposes. They are not an IES classification.

### Catalogue (lower sensitivity)

- **Contains:** standard number, title, year, committee, collection,
  description, page count, cover image, links to the Lighting Library and the
  store, and the titles and page numbers of illuminance tables. No table values.
- **Example question:** "Which current IES standards are in this collection?"
- **Limited by:** request quotas only.

### Outlines (lower sensitivity)

- **Contains:** the section headings of a standard, with page numbers and links.
  It is a table of contents.
- **Example question:** "Which sections does this standard have?"
- **Limited by:** request quotas only.

### Definitions (lower to medium sensitivity)

- **Contains:** the full text of matching definitions from ANSI/IES LS-1, the
  IES standard for lighting terms, with a citation.
- **Example question:** "What does IES mean by 'glare'?"
- **Limited by:** request quotas only. A request returns at most five
  definitions, but there is no cap on how many different ones a partner can
  collect over time.
- **Note:** a partner with this group can receive LS-1 definitions even if LS-1
  is not on its list of licensed standards.

### Illuminance values (high sensitivity)

- **Contains:** recommended light levels from IES tables, with the application
  they apply to, the notes and footnotes that qualify them, and the source. A
  "record" is one row of a table. A lower and upper limit printed as two rows
  come back as one record.
- **Example question:** "What illuminance does IES recommend for an open
  office?"
- **Limited by:** request quotas and the new-record budget described below. At
  most five records per search.

### Text excerpts (medium to high sensitivity)

- **Contains:** the opening of a relevant passage from a standard, with its
  section and source. The length is 200, 280 or 400 characters on the three
  plans. IES can set it from 40 to 500.
- **Example question:** "What does IES say about glare in parking facilities?"
- **Limited by:** request quotas and a separate new-record budget. At most five
  excerpts per search.
- **Note:** excerpts come from the body text. The system filters out tables,
  notes, references and definitions. For a partner without the illuminance
  group, it also leaves out passages that appear to state a light level. These
  filters are automatic checks, so test them before launch.

## What partners can never get

- Full standards, pages, documents or PDFs.
- Superseded or deprecated editions. Only current standards are served.
- Member, customer or usage data belonging to IES or to anyone else.
- Bulk downloads or a way to page through all illuminance values or passages.
  (The catalogue list can be paged through.)
- AI-written answers or summaries. These are not in this version.
- Comparisons between editions.
- Standards that IES places on its exclusion list, whatever the partner's
  licence says. That list is currently empty.

## How access works

1. **Agreement.** IES and the company agree what it may use and on what terms.
2. **Set-up.** A staff member creates the partner in the **Partner API** tab of
   the IES Lens admin, chooses a plan and data groups, and sets any limits on
   standards. Staff can also set an end date for the agreement and restrict the
   internet addresses the partner may connect from.
3. **Key.** Staff issue a key. It is shown **once** and cannot be recovered. It
   should be sent through a secure channel, not ordinary email or chat.
4. **Use.** The partner's servers (not a web page or an app on a user's device)
   send requests to IES Lens with the key.
5. **Oversight.** Staff watch usage and alerts, and change limits, suspend or
   renew as needed.

A partner can have more than one key, for example while replacing an old one.
Limits belong to the partner, not the key, so a second key gives no extra
allowance. After the agreement's end date, access stops until staff enter a new
date.

## The three plans

A plan is a ready-made set of limits. These numbers are **starting points**.
IES has not confirmed them, and staff can change any of them for a particular
agreement. A plan sets numbers only. It does not choose data groups or
standards. No prices are attached.

| What the limit controls | Evaluation | Standard | Enterprise |
|---|---:|---:|---:|
| Requests per minute | 20 | 60 | 120 |
| Requests per day | 300 | 2,000 | 10,000 |
| Requests per month | 3,000 | 30,000 | 200,000 |
| New illuminance values per day | 15 | 40 | 100 |
| New illuminance values per 30 days | 60 | 250 | 600 |
| New illuminance values in total | 100 | 400 | 1,000 |
| Share of any one standard's illuminance values (never below 10) | 20% | 35% | 60% |
| New text excerpts per day | 20 | 60 | 150 |
| New text excerpts per 30 days | 100 | 400 | 1,200 |
| Text excerpts in total | 200 | 1,500 | 5,000 |
| Text excerpts from any one standard | 10 | 25 | 60 |
| Excerpt length (characters) | 200 | 280 | 400 |

A lower and upper limit pair counts as **two** illuminance values.

Days and months follow UTC (Coordinated Universal Time, the international
reference clock). Choosing a named plan again overwrites any custom numbers.

## How IES prevents wholesale copying

### The new-record budget

The system remembers what each partner has already received. Looking up
something it already has is **free** against the budget. Receiving something new
uses up part of an allowance.

An illustration, using the Evaluation plan (15 new illuminance values a day):

- On Monday a design tool asks about office lighting and receives three records
  it has never had. It has used 3 of the day's 15.
- On Tuesday another of its users asks the same thing and gets the same three
  records. No new allowance is used.
- Later the tool starts asking about one room type after another. Each new
  record draws the allowance down. When it runs out, new records are held back
  until the next day.

There are four limits, and all apply at once:

| Limit | What it means | When it frees up |
|---|---|---|
| Daily | New records today | The next day (UTC) |
| 30-day | New records in the last 30 days, today included | Day by day, as older days drop out |
| Overall | Everything new since the partner was set up | Only if IES staff raise or reset it |
| Per standard | How much can come from any single standard | Only if IES staff raise it or reset |

**What the partner sees.** The search still succeeds. Records it already has are
returned. In place of each new record that does not fit, there is a marker
saying a result was withheld, with its rank and nothing else. The answer also
names a limit that applied. If more than one did, it names only one. Running out of **requests** is different: the request
is refused and the partner is told when to try again.

A repeat lookup is free only against the new-record budget. It still counts as a
request. If IES changes a printed value, or the notes belonging to that row, the changed
record counts as new. So does an excerpt whose passage text changes.

### Other safeguards

- **Request quotas:** caps per minute, day and month.
- **Small answers:** no more than five illuminance records, excerpts or
  definitions per search.
- **Relevance threshold:** weak matches for illuminance values and excerpts are
  not returned.
- **Fixed excerpt opening:** a different question cannot reveal later text in
  the same passage.
- **Current standards only,** within the partner's licence.
- **Keys are not stored:** IES keeps only a scrambled fingerprint of each key.
- **Optional address restriction:** the key works only from listed addresses.
- **Fail closed:** if the system cannot check a key or a limit, it gives nothing.
- **Automatic suspension:** applies to one pattern only, heavy use of the daily
  illuminance allowance three days in a row (see below).
- **Master switch:** a developer can turn the whole Partner API off.

## What this does and does not guarantee

The limits **bound how much** a partner can ever accumulate under its settings.
They do **not make copying impossible**.

- A partner does receive the content up to its limits. Nothing technical stops
  it from storing it or passing it on.
- A standard with 10 rows or fewer of illuminance values can be received whole.
  So can any standard if staff choose "No limit" or set the share to 100%, as far
  as the other limits allow. The
  admin tab says "no one can copy a whole standard"; that is too strong for
  these cases.
- Limits are per partner record. A company set up twice gets two allowances.
  Separate partners could combine what they hold.
- Catalogue, outline and definition content has request quotas but no
  new-record budget.
- Rules on storage time, attribution, redistribution and AI training depend on
  the contract. The software does not enforce them.
- The existing member website and IES Lens app are a **separate door**. These
  limits do not apply to them. The member-side routes were tightened so they no
  longer hand out the illuminance table in bulk, but a subscriber can still see
  values through ordinary search, which has no daily cap; heavy use is flagged
  after the fact, not blocked.

Contract terms and careful choice of partners cover the rest.

## What IES can see

Staff see, for each partner, requests, errors, results, new and withheld
records, last call, how much of its total allowance is used and which standards
its records came from. Recent requests show what was searched.

- The detailed request log is kept for 90 days. It includes the first 200
  characters of each search, the caller's internet address and country, the name
  of the calling software and, if the partner sends one, a scrambled form of its
  own identifier for the end user. Partners should be told this.
- Daily usage totals, the record of what each partner has received, alerts and
  the history of staff changes are kept and not deleted.
- Some alerts, and each key's last-used record, also hold internet addresses.
  These are not removed after 90 days.
- Keys and the content of answers are not written to the request log.

### Alerts and what to do

Warning and critical alerts can be emailed to a staff inbox. **No inbox is set
yet.** Until one is, alerts appear only in the admin tab. The system never emails
partners.

| Alert, in plain words | Level | What staff should do |
|---|---|---|
| Half of an allowance used | Information (not emailed) | Nothing unless unexpected. |
| 80% of an allowance used | Warning | Nothing unless unexpected. |
| Allowance used up | Critical | Check the use matches the agreement before raising any limit. |
| Limit for one standard reached | Critical for values, warning for excerpts | Decide whether it looks like normal use or copying. Suspend by hand if copying. |
| Mostly new content requested | Warning | Look through recent searches for systematic collecting. |
| Daily or monthly request quota used up | Warning | Ask about expected volume. Raise it only if the agreement covers it. |
| Many refused sign-ins (50 or more in a day: bad keys or disallowed addresses) | Warning | Ask the partner to check its system. Cancel the key if it does not recognise the traffic. If no partner is identified, ask a developer to check for key guessing. |
| Two partners using the same address | Warning | Confirm they are independent. A shared hosting company is one innocent cause. |
| Daily illuminance allowance 80% used, three days running | Critical | The partner is suspended automatically unless that setting is off. Review its searches before resuming. |

Some alerts appear at once. Others are found by a check that runs once a day, so
they, and automatic suspension, can lag by up to about a day. The limits
themselves apply immediately. The "mostly new content" alert needs at least 50 records returned in a day, more
than 70% of them new, so it cannot occur on the Evaluation plan's limits.

### Monthly statement

Staff can download a spreadsheet for any month. It lists each partner's
agreement reference, billable requests, errors, new and repeat records, withheld
results, share of the total illuminance allowance used and any suspensions. It
contains **no prices or amounts**. The total-allowance figure is compared with
the limit in force when the file is downloaded, not the limit at the time.

A billable request is any request accepted against the partner's quota. That includes some that end in an error, such as a badly formed search, a
request for a standard outside the licence or a temporary failure at IES's end
after the request was accepted. A refused key, a request over quota or a request
for a data group the partner does not have is not counted.

## What every response carries

Each successful answer includes:

- **Attribution:** "© Illuminating Engineering Society (IES). Used under
  license."
- **Licence terms:** redistribution prohibited, AI training prohibited, how long
  the partner may store the answer (24 hours unless IES sets otherwise) and a
  terms version number. The written terms themselves do not yet exist in the
  project.

Illuminance records, excerpts and definitions also carry a source citation.
These, and catalogue entries and outlines, include links to the source where one
is available.

Illuminance records and excerpts on regulated topics (such as emergency
lighting, healthcare, energy codes or lighting ordinances) also carry this
notice about the authority having jurisdiction, meaning the body that enforces
the applicable codes:

> IES standards and guidance do not supersede applicable laws, codes,
> regulations, or project-specific requirements. For projects involving life
> safety, emergency systems, healthcare facilities, public safety, energy
> compliance, or other regulated applications, consult the applicable codes and
> coordinate with the Authority Having Jurisdiction (AHJ).

## Marketing-safe description

Do not publish this as available until IES has launched it.

**Blurb (about 60 words):**

> The IES Lens Partner API lets approved organizations show selected content from
> current Illuminating Engineering Society standards inside their own software.
> Depending on the agreement, partners can retrieve catalogue details, outlines,
> definitions, recommended illuminance values and short excerpts, with IES
> attribution and source information. Access is controlled, monitored and limited.
> It does not provide full standards or bulk downloads.

**Three benefits for partners:**

- Show recommendations from current IES standards inside your own product.
- Give users a citation, and a link to the IES Lighting Library where available.
- Look up again, without using more of the new-record allowance, anything you
  have already received (each lookup still counts as a request).

## Frequently asked questions

**Can a partner download a whole standard?**
No full document or PDF is ever provided. For illuminance values, a standard
with 10 rows or fewer can be received whole, as can any standard if staff remove
or fully open the per-standard limit, as far as the other limits allow.

**What happens if a key leaks?**
Staff cancel it and issue a new one. Until then, whoever holds it can act as the
partner: use its quota, draw on its allowance and repeat lookups of records it
already has. It does not get larger limits. An address restriction, if set,
blocks use from elsewhere.

**Can we turn a partner off immediately?**
Yes. Suspend the partner or cancel its keys in the admin tab. The next request
is refused. Content already received stays with the partner.

**Can we turn the whole thing off?**
Yes. A developer changes one setting and redeploys (publishes the updated
system). Staff can still use the admin tab.

**Does this affect member access to IES Lens?**
What members may access is unchanged, and the Partner API limits do not apply to
them. The member side has its own new limits against bulk collection, and saved
bookmarks no longer show illuminance values. Partners have their own keys and
rules, and receive no member data. Partner traffic runs on the same underlying system
as IES Lens.

**Can a partner's users sign in with IES membership through this?**
No. The key identifies the partner company, not its users.

**Will a partner always get an answer?**
No. A search can return nothing, or fewer results than exist. An empty answer
does not prove that IES has no recommendation.

**Are values converted between lux and footcandles?**
No. Values are the printed ones.

**What happens when a standard is superseded?**
It stops being served. A partner that asks for it by name is told it has been
superseded and, when known, what replaced it.

**Can staff give a partner more?**
Yes. Staff can raise limits (up to 600 requests per minute and 500 characters
per excerpt), remove any of the new-record limits, or reset the overall and
per-standard allowances. A reset needs a reason, and changes are recorded with
who made them.
A reset does not take back anything already received.

**Is there a test version for partners?**
No. There are no test keys, and the test ("staging") web address uses the same
live system and data. Turning the API on turns it on for both.

**Can partners manage their own account?**
No. IES staff make all changes to keys, limits and data groups.

## Decisions IES still needs to make

| Decision | What is in place now |
|---|---|
| Prices, and charges for use beyond a plan | No prices. Limits stop use; there is no overage charging. |
| Plan numbers | Proposed figures, not approved. |
| Which standards and collections are licensed to each partner | Set per partner. Blank means all current standards. |
| Standards excluded for everyone | List is empty. |
| Right to sublicense joint standards (for example ANSI/ASHRAE/IES 90.1 or ANSI/IES/NALMCO RP-36) | Open legal question. |
| Which data groups each kind of partner gets, especially values and excerpts | New partners get the catalogue only. |
| Licence terms document | None in the project. |
| Excerpt length policy | 200, 280 or 400 characters by plan. |
| How long partners may store answers, and attribution wording | 24 hours and the wording above, both needing sign-off. |
| Who receives and acts on alerts, including out of hours | Not set. |
| Whether automatic suspension suits paying partners, and who may resume | On by default. |
| When to reset overall allowances | Only by staff action. No schedule. |
| Support contact, response times and availability commitment | Error messages say "Contact IES" with no address. |
| Key delivery, key lifetime and whether to require address restrictions | Keys never expire unless staff set a period. |
| Privacy notice for the request log and retained records | Not written. |
| Alert sender address | noreply@lensy.ies.org. |
| Whether to offer AI-written answers later | Not offered. |
| First partners and opening date | None chosen. |

## Status

**Built and switched off by default.** Automated tests for the Partner API pass.
While it is off, partners cannot connect, but staff can set partners up once the
database update and software are deployed.

Before launch:

1. A developer checks that the new traffic-control settings do not clash with
   other IES systems, applies the database update and deploys with the API still
   off.
2. IES settles the decisions above, at least terms, pricing, data groups,
   exclusions, alert inbox and support contact.
3. Staff create an IES-owned test partner.
4. The team rehearses: keys, limits, alerts, suspension and the monthly
   statement. Staging is not separate, so this is done on a developer's own
   computer or by a deliberate, controlled opening with only the test partner.
5. Staff compare about 20 typical questions with answers in the IES Lens app, to
   check the relevance threshold.
6. A developer adds the recommended extra traffic limit at Cloudflare, the
   company that hosts the system.
7. IES approves opening, and a developer switches the API on.
