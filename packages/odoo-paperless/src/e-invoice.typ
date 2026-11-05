// The `E-invoice` PDF: a French rendering of a Peppol UBL invoice or credit
// note, made to be read by machines, with the original XML attached.
//
// Inputs, as paths under the Typst root:
//   data  the JSON from eInvoiceData() in e-invoice.ts, every value already
//         written as it is printed;
//   xml   the original UBL file, attached byte for byte.
//
// Paperless keeps the text of `pdftotext -layout`, so nothing sits beside
// anything else outside a table row: every block is full width and stacked,
// and every fact reads as one "Label : value" line, in order. Labels are
// right-aligned against a narrow gutter, so extractors that split on wide gaps
// keep each label with its value.
//
// No system font is used (--ignore-system-fonts), so the output is the same on
// every machine: DejaVu Sans for text, from the package's fonts/ folder since
// Typst has no sans built in, and Typst's built-in DejaVu Sans Mono for
// values, where OCR must not take a 0 for an O.

#let data = json(sys.inputs.at("data"))

#pdf.attach(
  data.attachment,
  read(sys.inputs.at("xml"), encoding: none),
  relationship: "source",
  mime-type: "application/xml",
  description: "Facture électronique Peppol originale (UBL)",
)

#set document(
  title: data.meta.title,
  author: data.meta.author,
  description: data.meta.description,
  keywords: data.meta.keywords,
)
#set text(font: "DejaVu Sans", size: 9.5pt, lang: "fr", region: "BE")
#set page(
  paper: "a4",
  margin: (x: 2cm, top: 2cm, bottom: 2.4cm),
  footer: context {
    set text(size: 8.5pt)
    line(length: 100%, stroke: 0.4pt)
    grid(
      columns: (1fr, auto),
      data.footer,
      [Page #counter(page).display() / #counter(page).final().first()],
    )
  },
)
#set table(stroke: none, inset: (x: 4pt, y: 5pt))

#let mono(body) = text(font: "DejaVu Sans Mono", body)
#let label(body) = text(weight: "bold", body)
#let section(body) = block(
  above: 1.4em,
  below: 0.6em,
  text(size: 12pt, weight: "bold", body),
)

// A field's value: several lines when it is a list, such as an address.
#let value(f) = {
  let lines = if type(f.value) == array { f.value } else { (f.value,) }
  let style = if f.at("strong", default: false) {
    v => text(weight: "bold", size: 11pt, v)
  } else if f.at("prose", default: false) {
    v => v
  } else {
    mono
  }
  lines.map(style).join(linebreak())
}

// Label and value, one pair per line.
#let fields(pairs) = grid(
  columns: (auto, 1fr),
  align: (right, left),
  column-gutter: 0.5em,
  row-gutter: 0.6em,
  ..pairs.map(f => (label(f.label + " :"), value(f))).flatten(),
)

#text(size: 22pt, weight: "bold", data.title)
#v(0.4em)
#fields(data.fields)

#for p in data.parties {
  v(1.1em)
  fields(p)
}

#section("Lignes")
#table(
  columns: (1fr, auto, auto, auto, auto),
  align: (left, right, right, right, right),
  table.header(
    label("Description"),
    label("Quantité"),
    label("Prix unitaire"),
    label("Taux TVA"),
    label("Montant HTVA"),
  ),
  table.hline(stroke: 0.6pt),
  ..data
    .lines
    .map(l => (
      [#l.name#if "description" in l [ \ #text(size: 8.5pt, l.description)]],
      mono(l.quantity),
      mono(l.unitPrice),
      mono(l.vat),
      mono(l.net),
    ))
    .flatten(),
  table.hline(stroke: 0.6pt),
)

#block(breakable: false)[
  #section("Récapitulatif TVA")
  #table(
    columns: (1fr, auto, auto),
    align: (left, right, right),
    table.header(label("Taux TVA"), label("Base HTVA"), label("Montant TVA")),
    table.hline(stroke: 0.4pt),
    ..data
      .vat
      .map(v => (
        [#mono(v.rate)#if "reason" in v [ \ #text(size: 8.5pt, v.reason)]],
        mono(v.taxable),
        mono(v.tax),
      ))
      .flatten(),
  )
]

// Each total is one right-aligned run, "Label : montant": the amounts line up
// on the right edge, and no gap separates a label from its amount.
#block(breakable: false, width: 100%)[
  #section("Totaux")
  #set par(spacing: 0.75em)
  #for t in data.totals {
    if t.at("strong", default: false) {
      align(right, box(fill: luma(235), inset: (x: 4pt, y: 4pt), text(
        weight: "bold",
      )[#t.label : #mono(t.value)]))
    } else {
      align(right, pad(right: 4pt)[#t.label : #mono(t.value)])
    }
  }
]

#if data.payment.len() > 0 {
  block(breakable: false)[
    #section("Paiement")
    #fields(data.payment)
  ]
}

#if data.notes.len() > 0 {
  section("Remarques")
  for note in data.notes [
    #par(note)
  ]
}

#v(1.4em)
#text(size: 8.5pt, data.provenance)
