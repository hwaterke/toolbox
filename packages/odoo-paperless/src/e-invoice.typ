// The `E-invoice` PDF: a French rendering of a Peppol UBL invoice or credit
// note, made to be read by OCR, with the original XML attached.
//
// Inputs, as paths under the Typst root:
//   data  the JSON from eInvoiceData() in e-invoice.ts, every value already
//         written as it is printed;
//   xml   the original UBL file, attached byte for byte.
//
// No system font is used (--ignore-system-fonts), so the output is the same on
// every machine: DejaVu Sans for text, from the package's fonts/ folder since
// Typst has no sans built in, and Typst's built-in DejaVu Sans Mono for
// numbers, where OCR must not take a 0 for an O.

#let data = json(sys.inputs.at("data"))

#pdf.attach(
  data.attachment,
  read(sys.inputs.at("xml"), encoding: none),
  relationship: "source",
  mime-type: "application/xml",
  description: "Facture électronique Peppol originale (UBL)",
)

#set document(title: data.title + " " + data.fields.at(0).value)
#set text(font: "DejaVu Sans", size: 9.5pt, lang: "fr", region: "BE")
#set page(
  paper: "a4",
  margin: (x: 2cm, top: 2cm, bottom: 2.8cm),
  footer: context {
    set text(size: 8.5pt)
    line(length: 100%, stroke: 0.4pt)
    grid(
      columns: (1fr, auto),
      column-gutter: 1em,
      data.footer,
      [Page #counter(page).display() / #counter(page).final().first()],
    )
  },
)
#set table(stroke: none, inset: (x: 4pt, y: 5pt))

#let mono(body) = text(font: "DejaVu Sans Mono", size: 9.5pt, body)
#let label(body) = text(weight: "bold", body)

// Label and value side by side, one pair per line.
#let fields(pairs) = grid(
  columns: (auto, 1fr),
  column-gutter: 1.2em,
  row-gutter: 0.6em,
  ..pairs.map(f => (label(f.label + " :"), mono(f.value))).flatten(),
)

#let party(p) = block(width: 100%)[
  #text(size: 9pt, upper(p.heading)) \
  #text(weight: "bold", size: 11.5pt, p.name) \
  #if "legalName" in p [#p.legalName \ ]
  #for line in p.address [#line \ ]
  #if "vat" in p [#label("N° TVA :") #mono(p.vat)]
]

#text(size: 22pt, weight: "bold", data.title)
#v(0.4em)
#fields(data.fields)
#v(1.2em)

#grid(
  columns: (1fr, 1fr),
  column-gutter: 2em,
  party(data.supplier), party(data.customer),
)
#v(1.2em)

#table(
  columns: (1fr, auto, auto, auto, auto),
  align: (left, right, right, right, right),
  table.header(
    label("Description"),
    label("Quantité"),
    label("Prix unitaire"),
    label("TVA"),
    label("Montant HTVA"),
  ),
  table.hline(stroke: 0.6pt),
  ..data
    .lines
    .map(l => (
      [#l.name#if "description" in l [ \ #text(size: 9pt, l.description)]],
      mono(l.quantity),
      mono(l.unitPrice),
      mono(l.vat),
      mono(l.net),
    ))
    .flatten(),
  table.hline(stroke: 0.6pt),
)
#v(1em)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  [
    #label("Récapitulatif TVA")
    #table(
      columns: (auto, auto, auto),
      align: (left, right, right),
      table.header(label("Taux"), label("Base HTVA"), label("TVA")),
      table.hline(stroke: 0.4pt),
      ..data
        .vat
        .map(v => (
          [#mono(v.rate)#if "reason" in v [ \ #text(size: 9pt, v.reason)]],
          mono(v.taxable),
          mono(v.tax),
        ))
        .flatten(),
    )
  ],
  table(
    columns: (auto, auto),
    align: (left, right),
    ..data
      .totals
      .map(t => if t.at("strong", default: false) {
        (
          table.cell(fill: luma(235), label(t.label)),
          table.cell(fill: luma(235), text(weight: "bold", mono(t.value))),
        )
      } else {
        (t.label, mono(t.value))
      })
      .flatten(),
  ),
)

#if data.payment.len() > 0 {
  v(1.2em)
  block(breakable: false)[
    #text(size: 12pt, weight: "bold", "Paiement")
    #v(0.2em)
    #fields(data.payment)
  ]
}

#if data.notes.len() > 0 {
  v(1.2em)
  text(size: 12pt, weight: "bold", "Remarques")
  for note in data.notes [
    #par(note)
  ]
}
