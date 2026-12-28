import { crc32 } from 'node:zlib'

// Only for the six small OOXML parts below. ZIP_STORED keeps the fixture deterministic.
function zip(parts: Record<string, string>) {
  const local: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  for (const [path, xml] of Object.entries(parts)) {
    const name = Buffer.from(path, 'ascii')
    const data = Buffer.from(xml)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x21, 12) // 1980-01-01
    header.writeUInt32LE(crc32(data), 14)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(name.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50)
    entry.writeUInt16LE(20, 4)
    header.copy(entry, 6, 4, 30)
    entry.writeUInt32LE(offset, 42)
    directory.push(Buffer.concat([entry, name]))
    local.push(header, name, data)
    offset += header.length + name.length + data.length
  }
  const index = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(directory.length, 8)
  end.writeUInt16LE(directory.length, 10)
  end.writeUInt32LE(index.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, index, end])
}

export function workbook(east: number, west: number) {
  const schemas = 'http://schemas.openxmlformats.org'
  const main = schemas + '/spreadsheetml/2006/main'
  const rel = schemas + '/officeDocument/2006/relationships'
  const pkg = schemas + '/package/2006'
  const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml'
  const sheet = (value: number) => `<worksheet xmlns="${main}"><sheetData>
    <row r="1"><c r="A1" t="n"><v>${value}</v></c></row></sheetData></worksheet>`
  return zip({
    '[Content_Types].xml': `<Types xmlns="${pkg}/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="${mime}.sheet.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="${mime}.worksheet+xml"/>
      <Override PartName="/xl/worksheets/sheet2.xml" ContentType="${mime}.worksheet+xml"/></Types>`,
    '_rels/.rels': `<Relationships xmlns="${pkg}/relationships">
      <Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${main}" xmlns:r="${rel}"><sheets>
      <sheet name="东区" sheetId="1" r:id="rId1"/>
      <sheet name="西区" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${pkg}/relationships">
      <Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="${rel}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': sheet(east),
    'xl/worksheets/sheet2.xml': sheet(west),
  })
}
