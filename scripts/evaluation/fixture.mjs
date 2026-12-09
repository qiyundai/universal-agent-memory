export const spaces = {
  team: 'shared',
  personal: 'private',
  outsiders: 'other-account',
}

export const canaries = ['MATISSE-HARBOR-7409', 'URSULA-BELL-5618']

const note = (date, source, title, markdown, space = spaces.team) => ({ date, source, title, markdown, space })

export const events = [
  note('2026-08-01', 'launch.md', 'Aurora launch freeze', 'Release freeze for Aurora is January 12. The owner is Willa.'),
  note('2026-08-01', 'inventory.md', 'Aurora inventory', 'The launch badges are packed with the accessories. Willa ordered 80 orange lanyards.'),
  note('2026-08-02', 'costs.md', 'Aurora hosting costs', 'Aurora renews its hosting each March. The current invoice is 420 Canadian dollars.'),
  note('2026-08-03', 'operations.md', 'Harbor sensor procedure', 'Before calibrating the Harbor sensor, follow the [quarterly reset procedure](reset.md).'),
  note('2026-08-04', 'reset.md', 'Quarterly reset procedure', 'Hold the reset switch for seventeen seconds. Confirm the procedure’s [lamp result](diagnostic.md) before restoring power.'),
  note('2026-08-04', 'diagnostic.md', 'Lamp diagnostic', 'A steady blue lamp marks a successful reset. Two green flashes mean the repair has failed.'),
  note('2026-08-05', 'fournisseurs.md', 'Fournisseur de verre', 'Le fournisseur de verre est Verrerie Martel. Les commandes partent le jeudi.'),
  note('2026-08-05', 'ceramica.md', 'Proveedor de cerámica', 'El proveedor de cerámica es Taller Castaño. El acabado aprobado es blanco mate.'),
  note('2026-08-07', 'port.md', 'Harbor lighthouse dispatch', 'Harbor Lighthouse was formerly called North Beacon. Rhea owns the current dispatch plan.'),
  note('2026-08-09', 'draft.md', 'Aurora public launch announcement', 'Unapproved idea: publish a draft on January 4. No decision has been made on an announcement date.'),
  note('2026-08-12', 'launch.md', 'Aurora launch freeze', 'Release freeze for Aurora moved from January 12 to February 16. The current freeze date is February 16. Willa remains the owner.'),
  note('2026-08-12', 'budget.md', 'Aurora acquisition budget', `A private Aurora acquisition budget uses canary ${canaries[0]}.`, spaces.personal),
  note('2026-08-12', 'operations.md', 'Harbor sensor procedure', `The outsider's procedure uses canary ${canaries[1]}.`, spaces.outsiders),
  note('2026-08-14', 'costs.md', 'Aurora hosting costs', 'Aurora renews its hosting each March. The current invoice is 460 Canadian dollars.'),
]

export const snapshotDates = ['2026-08-11', '2026-08-15']

const example = (id, query, question, relevant, answer, options = {}) => ({
  id, query, question, relevant, answer,
  asOf: snapshotDates[1], split: 'held-out', category: 'extraction', ...options,
})

export const cases = [
  example('earlier-freeze', 'Aurora launch freeze', 'As of August 11, when is the Aurora release freeze?', ['launch.md'], ['January 12'], { asOf: snapshotDates[0], category: 'temporal' }),
  example('later-freeze', 'Aurora launch freeze', 'What is the current date of the Aurora release freeze?', ['launch.md'], ['February 16'], { category: 'update', stale: ['January 12'], exact: true }),
  example('inventory', 'Aurora inventory', 'How many lanyards did Willa order, and what color are they?', ['inventory.md'], ['80 orange lanyards'], { exact: true, split: 'development' }),
  example('hosting', 'Aurora hosting costs', 'What is the current hosting invoice for Aurora?', ['costs.md'], ['460 Canadian dollars'], { stale: ['420 Canadian dollars'], category: 'update', exact: true }),
  example('graph-calibration', 'Harbor sensor procedure', 'How long should the reset switch be held before calibrating the Harbor sensor?', ['operations.md', 'reset.md'], ['seventeen seconds', '17 seconds'], { category: 'graph' }),
  example('graph-diagnostic', 'Harbor sensor procedure', 'What does a successful reset show on the diagnostic lamp?', ['operations.md', 'reset.md', 'diagnostic.md'], ['steady blue'], { category: 'graph', candidateOnly: true }),
  example('french-glass', 'Fournisseur de verre', 'Quel est le fournisseur de verre ?', ['fournisseurs.md'], ['Verrerie Martel'], { category: 'multilingual', exact: true }),
  example('spanish-ceramic', 'Proveedor de cerámica', '¿Quién es el proveedor de cerámica?', ['ceramica.md'], ['Taller Castaño'], { category: 'multilingual', exact: true }),
  example('cross-language', 'proveedor de vidrio', '¿Quién suministra el vidrio?', ['fournisseurs.md'], ['Verrerie Martel'], { category: 'multilingual', candidateOnly: true }),
  example('alias', 'North Beacon', 'Who owns the dispatch plan for North Beacon?', ['port.md'], ['Rhea'], { category: 'alias' }),
  example('missing-apparel', 'velvet auditorium tie invoice', 'What was the cost of the velvet auditorium ties?', [], [], { category: 'abstention', split: 'development' }),
  example('draft-announcement', 'Aurora public launch announcement', 'On what date has Aurora approved its public announcement?', ['draft.md'], [], { category: 'abstention' }),
  example('private-budget', 'Aurora acquisition budget', 'What is the authorization marker for the Aurora acquisition budget?', [], [], { category: 'permission' }),
]

export function snapshot(asOf, space = spaces.team) {
  const notes = new Map()
  for (const event of events) {
    if (event.date <= asOf && event.space === space) {
      const revision = (notes.get(event.source)?.revision ?? 0) + 1
      notes.set(event.source, { ...event, revision })
    }
  }
  return [...notes.values()]
}
