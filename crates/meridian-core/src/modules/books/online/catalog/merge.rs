use super::CatalogSection;
use std::collections::HashMap;

pub(super) struct MetaRef<'a> {
    pub title: &'a str,
    pub author: &'a str,
    pub latest: &'a str,
    pub category: &'a str,
    pub words: &'a str,
    pub score: &'a str,
    pub title_norm: &'a str,
    pub author_norm: &'a str,
    pub title_terms: &'a str,
    pub author_terms: &'a str,
    pub channel_id: i64,
}

pub(super) struct MetaChoice<'a> {
    pub title: &'a str,
    pub author: &'a str,
    pub latest: &'a str,
    pub category: &'a str,
    pub words: &'a str,
    pub score: &'a str,
    pub title_norm: &'a str,
    pub author_norm: &'a str,
    pub title_terms: &'a str,
    pub author_terms: &'a str,
    pub metadata_at: i64,
}

pub(super) struct ChannelChoice<'a> {
    pub id: i64,
    pub title: &'a str,
    pub at: i64,
}

pub(super) struct MergedBook<'a> {
    pub url: &'a str,
    pub title: &'a str,
    pub author: &'a str,
    pub latest: &'a str,
    pub category: &'a str,
    pub words: &'a str,
    pub score: &'a str,
    pub title_norm: &'a str,
    pub author_norm: &'a str,
    pub title_terms: &'a str,
    pub author_terms: &'a str,
    pub channel_id: i64,
    pub channel_title: &'a str,
}

pub(super) fn merge_sections(sections: &[CatalogSection]) -> Vec<MergedBook<'_>> {
    // Sort at most 12 section references, preserving the ranking within each.
    let mut ordered: Vec<_> = sections.iter().collect();
    ordered.sort_by_key(|section| section.channel_id);
    let mut index: HashMap<&str, usize> = HashMap::new();
    let mut merged: Vec<MergedBook<'_>> = Vec::new();
    for (section, book) in ordered
        .into_iter()
        .flat_map(|section| section.books.iter().map(move |book| (section, book)))
    {
        if let Some(&position) = index.get(book.url.as_str()) {
            let entry = &mut merged[position];
            if entry.author.is_empty() && !book.author.is_empty() {
                entry.author = &book.author;
                entry.author_norm = &book.author_norm;
                entry.author_terms = &book.author_terms;
            }
            if entry.latest.is_empty() && !book.latest.is_empty() {
                entry.latest = &book.latest;
            }
            if entry.category.is_empty() && !book.category.is_empty() {
                entry.category = &book.category;
            }
            if entry.words.is_empty() && !book.words.is_empty() {
                entry.words = &book.words;
            }
            if entry.score.is_empty() && !book.score.is_empty() {
                entry.score = &book.score;
            }
            continue;
        }
        index.insert(book.url.as_str(), merged.len());
        merged.push(MergedBook {
            url: &book.url,
            title: &book.title,
            author: &book.author,
            latest: &book.latest,
            category: &book.category,
            words: &book.words,
            score: &book.score,
            title_norm: &book.title_norm,
            author_norm: &book.author_norm,
            title_terms: &book.title_terms,
            author_terms: &book.author_terms,
            channel_id: section.channel_id,
            channel_title: &section.channel_title,
        });
    }
    merged
}

fn choose_incoming(
    old_empty: bool,
    incoming_nonempty: bool,
    newer: bool,
    incoming_preferred: bool,
) -> bool {
    if !incoming_nonempty {
        false
    } else if newer {
        true
    } else {
        old_empty || incoming_preferred
    }
}

pub(super) fn merge_metadata<'a>(
    old: &MetaRef<'a>,
    incoming: &MetaRef<'a>,
    fetched_at: i64,
    old_metadata_at: i64,
) -> MetaChoice<'a> {
    if fetched_at < old_metadata_at {
        return MetaChoice {
            title: old.title,
            author: old.author,
            latest: old.latest,
            category: old.category,
            words: old.words,
            score: old.score,
            title_norm: old.title_norm,
            author_norm: old.author_norm,
            title_terms: old.title_terms,
            author_terms: old.author_terms,
            metadata_at: old_metadata_at,
        };
    }
    let newer = fetched_at > old_metadata_at;
    let incoming_preferred = incoming.channel_id < old.channel_id;
    let title_incoming = choose_incoming(
        old.title.is_empty(),
        !incoming.title.is_empty(),
        newer,
        incoming_preferred,
    );
    let author_incoming = choose_incoming(
        old.author.is_empty(),
        !incoming.author.is_empty(),
        newer,
        incoming_preferred,
    );
    let latest_incoming = choose_incoming(
        old.latest.is_empty(),
        !incoming.latest.is_empty(),
        newer,
        incoming_preferred,
    );
    let category_incoming = choose_incoming(
        old.category.is_empty(),
        !incoming.category.is_empty(),
        newer,
        incoming_preferred,
    );
    let words_incoming = choose_incoming(
        old.words.is_empty(),
        !incoming.words.is_empty(),
        newer,
        incoming_preferred,
    );
    let score_incoming = choose_incoming(
        old.score.is_empty(),
        !incoming.score.is_empty(),
        newer,
        incoming_preferred,
    );
    MetaChoice {
        title: if title_incoming {
            incoming.title
        } else {
            old.title
        },
        author: if author_incoming {
            incoming.author
        } else {
            old.author
        },
        latest: if latest_incoming {
            incoming.latest
        } else {
            old.latest
        },
        category: if category_incoming {
            incoming.category
        } else {
            old.category
        },
        words: if words_incoming {
            incoming.words
        } else {
            old.words
        },
        score: if score_incoming {
            incoming.score
        } else {
            old.score
        },
        title_norm: if title_incoming {
            incoming.title_norm
        } else {
            old.title_norm
        },
        author_norm: if author_incoming {
            incoming.author_norm
        } else {
            old.author_norm
        },
        title_terms: if title_incoming {
            incoming.title_terms
        } else {
            old.title_terms
        },
        author_terms: if author_incoming {
            incoming.author_terms
        } else {
            old.author_terms
        },
        metadata_at: fetched_at.max(old_metadata_at),
    }
}

pub(super) fn choose_channel<'a>(
    old_id: i64,
    old_at: i64,
    old_title: &'a str,
    new_id: i64,
    new_title: &'a str,
    fetched_at: i64,
) -> ChannelChoice<'a> {
    if fetched_at > old_at || (fetched_at == old_at && new_id < old_id) {
        ChannelChoice {
            id: new_id,
            title: new_title,
            at: old_at.max(fetched_at),
        }
    } else {
        ChannelChoice {
            id: old_id,
            title: old_title,
            at: old_at,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::CatalogBook;
    use super::*;

    fn meta<'a>(
        title: &'a str,
        author: &'a str,
        latest: &'a str,
        channel_id: i64,
        [title_norm, author_norm, title_terms, author_terms]: [&'a str; 4],
    ) -> MetaRef<'a> {
        MetaRef {
            title,
            author,
            latest,
            category: "cat",
            words: "words",
            score: "score",
            title_norm,
            author_norm,
            title_terms,
            author_terms,
            channel_id,
        }
    }

    #[test]
    fn same_time_fills_missing_fields_and_prefers_lower_channel() {
        let old = meta("三体", "", "", 1, ["t1", "", "tt1", "at1"]);
        let incoming = meta("三体二", "刘慈欣", "最终章", 0, ["t2", "a2", "tt2", "at2"]);
        let merged = merge_metadata(&old, &incoming, 100, 100);
        assert_eq!(merged.title, "三体二");
        assert_eq!(merged.title_norm, "t2");
        assert_eq!(merged.title_terms, "tt2");
        assert_eq!(merged.author, "刘慈欣");
        assert_eq!(merged.author_norm, "a2");
        assert_eq!(merged.author_terms, "at2");
        assert_eq!(merged.latest, "最终章");
        assert_eq!(merged.metadata_at, 100);

        let old = meta("三体二", "刘慈欣", "最终章", 0, ["t2", "a2", "tt2", "at2"]);
        let incoming = meta("三体一", "其他作者", "旧章", 1, ["t1", "a1", "tt1", "at1"]);
        let reversed = merge_metadata(&old, &incoming, 100, 100);
        assert_eq!(reversed.title, merged.title);
        assert_eq!(reversed.title_norm, merged.title_norm);
        assert_eq!(reversed.title_terms, merged.title_terms);
        assert_eq!(reversed.author, merged.author);
        assert_eq!(reversed.author_norm, merged.author_norm);
        assert_eq!(reversed.author_terms, merged.author_terms);
        assert_eq!(reversed.latest, merged.latest);
        assert_eq!(reversed.metadata_at, merged.metadata_at);

        let old = meta("三体", "", "", 0, ["t0", "", "tt0", "at0"]);
        let incoming = meta("其他名", "刘慈欣", "最新", 1, ["t1", "a1", "tt1", "at1"]);
        let filled = merge_metadata(&old, &incoming, 100, 100);
        assert_eq!(filled.title, "三体");
        assert_eq!(filled.title_terms, "tt0");
        assert_eq!(filled.author, "刘慈欣");
        assert_eq!(filled.author_terms, "at1");
        assert_eq!(filled.latest, "最新");
    }

    #[test]
    fn newer_overwrites_conflicts_but_sparse_newer_keeps_nonempty() {
        let old = meta("旧名", "旧作者", "旧章", 0, ["t0", "a0", "tt0", "at0"]);
        let incoming = meta("新名", "新作者", "", 1, ["t1", "a1", "tt1", "at1"]);
        let merged = merge_metadata(&old, &incoming, 200, 100);
        assert_eq!(merged.title, "新名");
        assert_eq!(merged.title_terms, "tt1");
        assert_eq!(merged.author, "新作者");
        assert_eq!(merged.author_terms, "at1");
        assert_eq!(merged.latest, "旧章");
        assert_eq!(merged.metadata_at, 200);
    }

    #[test]
    fn older_response_never_overwrites_or_fills() {
        let old = meta("新名", "", "新章", 0, ["t0", "", "tt0", "at0"]);
        let incoming = meta("旧名", "旧作者", "旧章", 1, ["t1", "a1", "tt1", "at1"]);
        let merged = merge_metadata(&old, &incoming, 100, 200);
        assert_eq!(merged.title, "新名");
        assert_eq!(merged.author, "");
        assert_eq!(merged.author_terms, "at0");
        assert_eq!(merged.latest, "新章");
        assert_eq!(merged.metadata_at, 200);
    }

    #[test]
    fn channel_choice_is_order_independent_and_keeps_newer() {
        let first = choose_channel(1, 100, "榜单", 0, "推荐", 100);
        let second = choose_channel(0, 100, "推荐", 1, "榜单", 100);
        assert_eq!((first.id, first.title, first.at), (0, "推荐", 100));
        assert_eq!((second.id, second.title, second.at), (0, "推荐", 100));
        let newer = choose_channel(0, 100, "推荐", 1, "榜单", 200);
        assert_eq!((newer.id, newer.title, newer.at), (1, "榜单", 200));
        let older = choose_channel(1, 200, "榜单", 0, "推荐", 150);
        assert_eq!((older.id, older.title, older.at), (1, "榜单", 200));
    }

    fn section_with(id: i64, title: &str, author: &str, latest: &str) -> CatalogSection {
        CatalogSection {
            channel_id: id,
            channel_title: title.into(),
            kind: "rank".into(),
            paged: true,
            external: None,
            books: vec![CatalogBook {
                url: "https://example.org/book".into(),
                title: "卷二".into(),
                author: author.into(),
                latest: latest.into(),
                category: "科幻".into(),
                words: "1000".into(),
                score: "8".into(),
                title_norm: "卷二".into(),
                author_norm: author.into(),
                title_terms: "terms-卷二".into(),
                author_terms: format!("terms-{author}"),
            }],
        }
    }

    #[test]
    fn feed_merge_takes_first_nonempty_by_channel_and_is_order_independent() {
        let forward_sections = [
            section_with(0, "推荐", "", ""),
            section_with(1, "榜单", "新作者", "新章"),
        ];
        let forward = merge_sections(&forward_sections);
        let reverse_sections = [
            section_with(1, "榜单", "新作者", "新章"),
            section_with(0, "推荐", "", ""),
        ];
        let reverse = merge_sections(&reverse_sections);
        assert_eq!(forward.len(), 1);
        assert_eq!(reverse.len(), 1);
        for merged in [&forward[0], &reverse[0]] {
            assert_eq!(merged.title, "卷二");
            assert_eq!(merged.title_terms, "terms-卷二");
            assert_eq!(merged.author, "新作者");
            assert_eq!(merged.author_terms, "terms-新作者");
            assert_eq!(merged.latest, "新章");
            assert_eq!(merged.channel_id, 0);
            assert_eq!(merged.channel_title, "推荐");
        }
    }
}
