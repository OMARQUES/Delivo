import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = resolve(scriptDir, '..')
const sourcePath = resolve(
  repositoryRoot,
  process.argv[2] ?? 'docs/catalogo-de-funcionalidades.md',
)
const outputPath = resolve(
  repositoryRoot,
  process.argv[3] ?? 'docs/catalogo-de-funcionalidades.docx',
)
const expectedCatalogEntries = 292

const source = readFileSync(sourcePath, 'utf8')
const lines = source.split(/\r?\n/)

function escapeXml(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function plainText(value) {
  return value
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^>\s?/, '')
    .trim()
}

function run(value, options = {}) {
  const properties = [
    options.bold ? '<w:b/>' : '',
    options.italic ? '<w:i/>' : '',
    options.color ? `<w:color w:val="${options.color}"/>` : '',
    options.size ? `<w:sz w:val="${options.size}"/><w:szCs w:val="${options.size}"/>` : '',
    options.font
      ? `<w:rFonts w:ascii="${options.font}" w:hAnsi="${options.font}" w:cs="${options.font}"/>`
      : '',
  ].join('')
  return `<w:r>${properties ? `<w:rPr>${properties}</w:rPr>` : ''}<w:t xml:space="preserve">${escapeXml(value)}</w:t></w:r>`
}

function inlineRuns(value, baseOptions = {}) {
  const normalized = value.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  const parts = normalized.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).filter(Boolean)
  return parts
    .map((part) => {
      if (part.startsWith('**') && part.endsWith('**')) {
        return run(part.slice(2, -2), { ...baseOptions, bold: true })
      }
      if (part.startsWith('`') && part.endsWith('`')) {
        return run(part.slice(1, -1), {
          ...baseOptions,
          font: 'Consolas',
          color: baseOptions.color ?? '44546A',
        })
      }
      return run(part, baseOptions)
    })
    .join('')
}

function paragraph(content, options = {}) {
  const properties = [
    options.style ? `<w:pStyle w:val="${options.style}"/>` : '',
    options.pageBreakBefore ? '<w:pageBreakBefore/>' : '',
    options.keepNext ? '<w:keepNext/>' : '',
    options.align ? `<w:jc w:val="${options.align}"/>` : '',
    options.shading ? `<w:shd w:val="clear" w:color="auto" w:fill="${options.shading}"/>` : '',
    options.border
      ? `<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="${options.border}"/></w:pBdr>`
      : '',
    options.bulletLevel !== undefined
      ? `<w:numPr><w:ilvl w:val="${options.bulletLevel}"/><w:numId w:val="1"/></w:numPr>`
      : '',
    `<w:spacing w:before="${options.before ?? 0}" w:after="${options.after ?? 120}" w:line="${options.line ?? 276}" w:lineRule="auto"/>`,
  ].join('')
  const bookmark = options.bookmark
    ? `<w:bookmarkStart w:id="${options.bookmark.id}" w:name="${options.bookmark.name}"/>`
    : ''
  const bookmarkEnd = options.bookmark
    ? `<w:bookmarkEnd w:id="${options.bookmark.id}"/>`
    : ''
  return `<w:p><w:pPr>${properties}</w:pPr>${bookmark}${content}${bookmarkEnd}</w:p>`
}

function pageBreak() {
  return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
}

function statusColor(status) {
  if (status.includes('Implementada') || status.includes('✅')) return '217346'
  if (status.includes('Parcial') || status.includes('elaboração') || status.includes('🟡')) return 'C65911'
  if (status.includes('Planejada') || status.includes('📋')) return '1F4E79'
  if (status.includes('Aguardando') || status.includes('🧭')) return '7030A0'
  if (status.includes('Bloqueada') || status.includes('⛔')) return 'C00000'
  if (status.includes('Possibilidade') || status.includes('💡')) return '7F6000'
  if (status.includes('Substituída') || status.includes('🕰️')) return '666666'
  return '44546A'
}

function tableCells(line) {
  return line
    .slice(1, -1)
    .split('|')
    .map((cell) => cell.trim())
}

const title = plainText(
  lines.find((line) => line.startsWith('# '))?.slice(2)
    ?? 'Catálogo de funcionalidades',
)
const updatedAt = plainText(
  lines.find((line) => line.startsWith('**Atualizado em:**')) ?? '',
)
const audienceStart = lines.findIndex((line) => line.startsWith('**Público:**'))
const audience = plainText(
  audienceStart >= 0
    ? `${lines[audienceStart]} ${lines[audienceStart + 1]?.trim() ?? ''}`
    : '',
)
const majorSections = lines
  .filter((line) => /^## (?:\d+\.|Como ler|Visão geral)/.test(line))
  .map((line) => plainText(line.slice(3)))

const body = []
let bookmarkId = 1
let catalogEntryCount = 0

body.push(paragraph(run(title, { bold: true, color: '16324F', size: 50 }), {
  style: 'Title',
  align: 'center',
  after: 240,
}))
body.push(paragraph(run('Inventário completo do produto', {
  color: '3E6680',
  size: 28,
}), {
  style: 'Subtitle',
  align: 'center',
  after: 360,
}))
body.push(paragraph(run(updatedAt, { bold: true, color: '44546A' }), {
  align: 'center',
  after: 80,
}))
body.push(paragraph(run(audience, { color: '666666' }), {
  align: 'center',
  after: 420,
}))
body.push(paragraph(
  inlineRuns(
    `Documento para leitura humana • ${expectedCatalogEntries} itens catalogados • Estados e referências rastreáveis`,
  ),
  {
    align: 'center',
    shading: 'EAF2F8',
    border: '2E75B6',
    before: 160,
    after: 160,
  },
))
body.push(paragraph(
  inlineRuns(
    'Atenção: “implementada” indica existência no sistema e evidência registrada. Não significa liberação em produção. O ambiente público atual é de testes.',
  ),
  {
    shading: 'FFF4CE',
    border: 'C65911',
    before: 360,
    after: 180,
  },
))
body.push(pageBreak())
body.push(paragraph(run('Sumário', { bold: true, color: '16324F' }), {
  style: 'Heading1',
  keepNext: true,
}))
for (const section of majorSections) {
  body.push(paragraph(inlineRuns(section), {
    bulletLevel: 0,
    after: 80,
  }))
}
body.push(pageBreak())

let index = lines.findIndex((line) => line.startsWith('## '))
while (index >= 0 && index < lines.length) {
  const line = lines[index]

  if (!line.trim() || line === '---') {
    index += 1
    continue
  }

  if (line.startsWith('## ')) {
    const heading = plainText(line.slice(3))
    body.push(paragraph(inlineRuns(heading, {
      bold: true,
      color: '16324F',
    }), {
      style: 'Heading1',
      pageBreakBefore: /^\d+\./.test(heading),
      keepNext: true,
      after: 180,
    }))
    index += 1
    continue
  }

  if (line.startsWith('### ')) {
    body.push(paragraph(inlineRuns(plainText(line.slice(4)), {
      bold: true,
      color: '2E75B6',
    }), {
      style: 'Heading2',
      keepNext: true,
      before: 180,
      after: 100,
    }))
    index += 1
    continue
  }

  if (line.startsWith('|')) {
    const table = []
    while (index < lines.length && lines[index].startsWith('|')) {
      table.push(tableCells(lines[index]))
      index += 1
    }
    const header = table[0] ?? []
    const dataRows = table.slice(2)
    for (const row of dataRows) {
      if (row.length < 2) continue
      catalogEntryCount += 1
      const bookmark = {
        id: bookmarkId,
        name: `_catalog_entry_${String(catalogEntryCount).padStart(4, '0')}`,
      }
      bookmarkId += 1

      if (header[0] === 'Estado') {
        body.push(paragraph(inlineRuns(row[0], {
          bold: true,
          color: statusColor(row[0]),
        }), {
          bulletLevel: 0,
          keepNext: true,
          after: 40,
          bookmark,
        }))
        body.push(paragraph(inlineRuns(row[1]), {
          bulletLevel: 1,
          after: 120,
        }))
        continue
      }

      body.push(paragraph(inlineRuns(row[0], {
        bold: true,
        color: '1F1F1F',
      }), {
        bulletLevel: 0,
        keepNext: true,
        before: 60,
        after: 40,
        bookmark,
      }))
      body.push(paragraph(
        `${run('Descrição: ', { bold: true, color: '44546A' })}${inlineRuns(row[1])}`,
        {
          bulletLevel: 1,
          after: 35,
        },
      ))
      if (row[2]) {
        body.push(paragraph(
          `${run('Situação: ', { bold: true, color: statusColor(row[2]) })}${inlineRuns(row[2], {
            color: statusColor(row[2]),
          })}`,
          {
            bulletLevel: 1,
            after: 140,
          },
        ))
      }
    }
    continue
  }

  if (line.startsWith('- ')) {
    body.push(paragraph(inlineRuns(line.slice(2)), {
      bulletLevel: 0,
      after: 80,
    }))
    index += 1
    continue
  }

  if (line.startsWith('>')) {
    const quoteParts = []
    while (index < lines.length && lines[index].startsWith('>')) {
      quoteParts.push(plainText(lines[index]))
      index += 1
    }
    body.push(paragraph(inlineRuns(quoteParts.join(' ')), {
      style: 'Quote',
      shading: 'FFF4CE',
      border: 'C65911',
      before: 100,
      after: 180,
    }))
    continue
  }

  const paragraphLines = []
  while (
    index < lines.length
    && lines[index].trim()
    && !/^(?:## |### |\||- |> |---$)/.test(lines[index])
  ) {
    paragraphLines.push(lines[index].trim())
    index += 1
  }
  if (paragraphLines.length > 0) {
    body.push(paragraph(inlineRuns(paragraphLines.join(' ')), {
      after: 140,
    }))
    continue
  }

  index += 1
}

if (catalogEntryCount !== expectedCatalogEntries) {
  throw new Error(
    `Catalog entry count mismatch: expected ${expectedCatalogEntries}, found ${catalogEntryCount}`,
  )
}

const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    ${body.join('\n')}
    <w:sectPr>
      <w:headerReference w:type="default" r:id="rId1"/>
      <w:footerReference w:type="default" r:id="rId2"/>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="568" w:footer="568" w:gutter="0"/>
      <w:cols w:space="708"/>
      <w:docGrid w:linePitch="360"/>
    </w:sectPr>
  </w:body>
</w:document>`

const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault><w:rPr><w:rFonts w:ascii="Aptos" w:hAnsi="Aptos" w:cs="Arial"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="pt-BR"/></w:rPr></w:rPrDefault>
    <w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/><w:qFormat/>
    <w:rPr><w:rFonts w:ascii="Aptos" w:hAnsi="Aptos" w:cs="Arial"/><w:color w:val="222222"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Title">
    <w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Subtitle"/><w:qFormat/>
    <w:pPr><w:spacing w:before="1800" w:after="240"/><w:jc w:val="center"/></w:pPr>
    <w:rPr><w:b/><w:color w:val="16324F"/><w:sz w:val="50"/><w:szCs w:val="50"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Subtitle">
    <w:name w:val="Subtitle"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:spacing w:after="360"/><w:jc w:val="center"/></w:pPr>
    <w:rPr><w:color w:val="3E6680"/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="300" w:after="180"/><w:outlineLvl w:val="0"/></w:pPr>
    <w:rPr><w:b/><w:color w:val="16324F"/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="220" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr>
    <w:rPr><w:b/><w:color w:val="2E75B6"/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Quote">
    <w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:ind w:left="360" w:right="180"/><w:spacing w:before="100" w:after="180"/></w:pPr>
    <w:rPr><w:i/><w:color w:val="5B4A00"/></w:rPr>
  </w:style>
</w:styles>`

const numberingXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0">
    <w:multiLevelType w:val="multilevel"/>
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/>
      <w:pPr><w:tabs><w:tab w:val="num" w:pos="540"/></w:tabs><w:ind w:left="540" w:hanging="280"/></w:pPr>
      <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:color w:val="2E75B6"/></w:rPr>
    </w:lvl>
    <w:lvl w:ilvl="1">
      <w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="◦"/><w:lvlJc w:val="left"/>
      <w:pPr><w:tabs><w:tab w:val="num" w:pos="1080"/></w:tabs><w:ind w:left="1080" w:hanging="260"/></w:pPr>
      <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:color w:val="7F8C8D"/></w:rPr>
    </w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
</w:numbering>`

const headerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p>
    <w:pPr><w:jc w:val="right"/><w:pBdr><w:bottom w:val="single" w:sz="4" w:space="4" w:color="D9E2F3"/></w:pBdr></w:pPr>
    ${run('DELIVERY  •  CATÁLOGO DE FUNCIONALIDADES', { bold: true, color: '3E6680', size: 16 })}
  </w:p>
</w:hdr>`

const footerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p>
    <w:pPr><w:jc w:val="center"/></w:pPr>
    ${run('Página ', { color: '666666', size: 18 })}
    <w:fldSimple w:instr="PAGE"><w:r><w:rPr><w:color w:val="666666"/><w:sz w:val="18"/></w:rPr><w:t>1</w:t></w:r></w:fldSimple>
  </w:p>
</w:ftr>`

const settingsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:zoom w:percent="100"/>
  <w:defaultTabStop w:val="720"/>
  <w:updateFields w:val="true"/>
  <w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat>
</w:settings>`

const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
  <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
  <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`

const packageRelationshipsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`

const documentRelationshipsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
</Relationships>`

const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
  xmlns:dc="http://purl.org/dc/elements/1.1/"
  xmlns:dcterms="http://purl.org/dc/terms/"
  xmlns:dcmitype="http://purl.org/dc/dcmitype/"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(title)}</dc:title>
  <dc:subject>Inventário humano de funcionalidades implementadas, planejadas e futuras</dc:subject>
  <dc:creator>Delivery</dc:creator>
  <cp:lastModifiedBy>Delivery</cp:lastModifiedBy>
  <dc:language>pt-BR</dc:language>
  <dcterms:created xsi:type="dcterms:W3CDTF">2026-07-23T00:00:00Z</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">2026-07-23T00:00:00Z</dcterms:modified>
</cp:coreProperties>`

const appXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"
  xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">
  <Application>Delivery feature catalog generator</Application>
  <DocSecurity>0</DocSecurity>
  <ScaleCrop>false</ScaleCrop>
  <Company>Delivery</Company>
  <AppVersion>1.0</AppVersion>
</Properties>`

const temporaryDirectory = mkdtempSync(
  resolve(tmpdir(), 'delivery-feature-catalog-'),
)
try {
  mkdirSync(resolve(temporaryDirectory, '_rels'), { recursive: true })
  mkdirSync(resolve(temporaryDirectory, 'docProps'), { recursive: true })
  mkdirSync(resolve(temporaryDirectory, 'word', '_rels'), { recursive: true })

  writeFileSync(resolve(temporaryDirectory, '[Content_Types].xml'), contentTypesXml)
  writeFileSync(resolve(temporaryDirectory, '_rels', '.rels'), packageRelationshipsXml)
  writeFileSync(resolve(temporaryDirectory, 'docProps', 'core.xml'), coreXml)
  writeFileSync(resolve(temporaryDirectory, 'docProps', 'app.xml'), appXml)
  writeFileSync(resolve(temporaryDirectory, 'word', 'document.xml'), documentXml)
  writeFileSync(resolve(temporaryDirectory, 'word', 'styles.xml'), stylesXml)
  writeFileSync(resolve(temporaryDirectory, 'word', 'numbering.xml'), numberingXml)
  writeFileSync(resolve(temporaryDirectory, 'word', 'settings.xml'), settingsXml)
  writeFileSync(resolve(temporaryDirectory, 'word', 'header1.xml'), headerXml)
  writeFileSync(resolve(temporaryDirectory, 'word', 'footer1.xml'), footerXml)
  writeFileSync(
    resolve(temporaryDirectory, 'word', '_rels', 'document.xml.rels'),
    documentRelationshipsXml,
  )

  mkdirSync(dirname(outputPath), { recursive: true })
  rmSync(outputPath, { force: true })
  execFileSync('zip', ['-q', '-X', '-r', outputPath, '.'], {
    cwd: temporaryDirectory,
    stdio: 'inherit',
  })
} finally {
  rmSync(temporaryDirectory, { recursive: true, force: true })
}

process.stdout.write(`${JSON.stringify({
  source: sourcePath,
  output: outputPath,
  catalogEntries: catalogEntryCount,
  majorSections: majorSections.length,
})}\n`)
