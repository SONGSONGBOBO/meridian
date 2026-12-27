//! All reflowable formats go through the same bounded UTF-8 section writer.
use super::Result;
use crate::CoreError;
use encoding_rs::{DecoderResult, Encoding, GB18030, UTF_8};
use regex::Regex;
use std::fs::File;
use std::io::{BufWriter, Read, Seek, Write};
use std::path::Path;
use std::sync::LazyLock;

pub(super) const BLOCK: usize = 32 * 1024;
// Even one-character lines produce one DOM paragraph each on the client.
const MAX_PARAGRAPHS: usize = 384;
const MAX_SECTIONS: usize = 50_000;
static HEADING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:第\s*[〇零一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾\d]+\s*[章回节卷部篇集幕话]|卷[一二三四五六七八九十百\d]+|序章|序言|楔子|前言|后记|尾声|番外|终章|chapter\s+[\divxlcdm]+\b|part\s+[\divxlcdm]+\b|#{1,6}\s+)").unwrap()
});

#[derive(Debug)]
pub(super) struct Section {
    pub title: String,
    pub offset: usize,
    pub length: usize,
}

pub(super) struct Writer {
    file: BufWriter<File>,
    sections: Vec<Section>,
    offset: usize,
    length: usize,
    paragraphs: usize,
    heading: String,
    part: usize,
}

impl Writer {
    pub fn new(path: &Path) -> Result<Self> {
        Ok(Self {
            file: BufWriter::new(File::create(path)?),
            sections: vec![],
            offset: 0,
            length: 0,
            paragraphs: 0,
            heading: String::new(),
            part: 1,
        })
    }

    fn flush(&mut self) -> Result<()> {
        if self.length == 0 && (self.heading.is_empty() || self.part > 1) {
            return Ok(());
        }
        if self.sections.len() >= MAX_SECTIONS {
            return Err(CoreError::bad_request("分节过多，请拆分后再导入"));
        }
        let title = if self.heading.is_empty() {
            if self.part == 1 {
                "正文".into()
            } else {
                format!("正文（{}）", self.part)
            }
        } else if self.part > 1 {
            format!("{}（续 {}）", self.heading, self.part)
        } else {
            self.heading.clone()
        };
        self.sections.push(Section {
            title,
            offset: self.offset,
            length: self.length,
        });
        self.offset += self.length;
        self.length = 0;
        self.paragraphs = 0;
        self.part += 1;
        Ok(())
    }

    pub fn paragraph(&mut self, line: &str, heading: bool) -> Result<()> {
        let mut line = line.trim();
        if line.is_empty() {
            return Ok(());
        }
        if line.contains('\0') {
            return Err(CoreError::bad_request("文件含二进制内容，无法作为文本阅读"));
        }
        if line.len() <= 300 && (heading || HEADING.is_match(line)) {
            self.flush()?;
            self.heading = line.trim_start_matches('#').trim().to_owned();
            self.part = 1;
            return Ok(());
        }
        while !line.is_empty() {
            if self.paragraphs == MAX_PARAGRAPHS
                || (self.length + line.len() + 1 > BLOCK && self.length > 0)
            {
                self.flush()?;
            }
            let mut n = line.len().min(BLOCK - 1);
            while !line.is_char_boundary(n) {
                n -= 1;
            }
            self.file.write_all(&line.as_bytes()[..n])?;
            self.file.write_all(b"\n")?;
            self.length += n + 1;
            self.paragraphs += 1;
            line = &line[n..];
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<Vec<Section>> {
        self.flush()?;
        self.file.flush()?;
        if self.sections.is_empty() {
            return Err(CoreError::bad_request("没有可阅读的文字"));
        }
        Ok(self.sections)
    }
}

// Do not guess from a short ASCII prefix. On invalid UTF-8, replay the staged
// file through GB18030 (including GBK). A BOM is authoritative.
pub(super) fn plain(mut file: File, path: &Path) -> Result<(Vec<Section>, String)> {
    let mut prefix = [0; 3];
    let n = file.read(&mut prefix)?;
    let bom = Encoding::for_bom(&prefix[..n]);
    let mut encoding = bom.map(|v| v.0).unwrap_or(UTF_8);
    loop {
        file.rewind()?;
        let mut writer = Writer::new(path)?;
        if decode(&mut file, encoding, &mut writer)? {
            return Ok((writer.finish()?, encoding.name().into()));
        }
        if bom.is_some() || encoding == GB18030 {
            return Err(CoreError::bad_request(
                "无法识别编码，请转换为 UTF-8 后重试",
            ));
        }
        encoding = GB18030;
    }
}

fn decode(file: &mut File, encoding: &'static Encoding, writer: &mut Writer) -> Result<bool> {
    let mut decoder = encoding.new_decoder_with_bom_removal();
    let mut bytes = vec![0; 64 * 1024];
    let mut buffer = String::with_capacity(256 * 1024);
    loop {
        let n = file.read(&mut bytes)?;
        let mut input = &bytes[..n];
        loop {
            let (state, read) =
                decoder.decode_to_string_without_replacement(input, &mut buffer, n == 0);
            input = &input[read..];
            if matches!(state, DecoderResult::Malformed(..)) {
                return Ok(false);
            }
            let mut start = 0;
            for (i, _) in buffer.match_indices(['\r', '\n']) {
                writer.paragraph(&buffer[start..i], false)?;
                start = i + 1;
            }
            while buffer.len() - start >= BLOCK {
                let mut end = start + BLOCK - 1;
                while !buffer.is_char_boundary(end) {
                    end -= 1;
                }
                writer.paragraph(&buffer[start..end], false)?;
                start = end;
            }
            buffer.drain(..start);
            if state == DecoderResult::InputEmpty {
                break;
            }
        }
        if n == 0 {
            writer.paragraph(&buffer, false)?;
            return Ok(true);
        }
    }
}
