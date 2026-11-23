from chaukas.normalize import normalize, phonetic_key
from chaukas.resolve import AliasIndex


def test_number_words_become_digits():
    assert normalize("chhe do shunya paanch") == "6205"
    assert normalize("six two zero five") == "6205"
    assert normalize("press chaudah") == "press 14"
    assert normalize("Bearing-6205!") == "bearing 6205"


def test_spelling_variants_of_long_number_words():
    assert normalize("press chauda") == "press 14"
    assert normalize("press chaudaa") == "press 14"
    assert normalize("solaah") == "16"
    # ordinary words must not be rewritten
    assert normalize("compressor conveyor bearing") == "compressor conveyor bearing"


def test_phonetic_key_ignores_vowel_spelling():
    assert phonetic_key("chaudhary") == phonetic_key("chaudary")


def test_exact_and_near_duplicates_never_swap(index):
    assert index.resolve("machine", "press 14").top.id == "MCH-014"
    assert index.resolve("machine", "press 4").top.id == "MCH-004"
    assert index.resolve("part", "bearing 6205").top.id == "BRG-6205"
    assert index.resolve("part", "bearing 6305").top.id == "BRG-6305"


def test_missing_number_variant_is_not_silently_resolved(index):
    r = index.resolve("machine", "press 41")  # not a machine
    assert r.status != "resolved"
    r = index.resolve("part", "bearing 6405")
    assert r.status != "resolved"


def test_hindi_number_words_resolve(index):
    assert index.resolve("part", "chhe do shunya paanch bearing").top.id == "BRG-6205"
    assert index.resolve("machine", "press chauda").top.id == "MCH-014"


def test_shared_alias_is_ambiguous(index):
    index.add_alias("machine", "MCH-021", "belt wala")
    index.add_alias("machine", "MCH-022", "belt wala")
    r = index.resolve("machine", "belt wala")
    assert r.status == "ambiguous"
    assert {c.id for c in r.candidates} == {"MCH-021", "MCH-022"}


def test_learned_alias_is_used_after_approval(index):
    assert index.resolve("machine", "bada press").status == "unknown"
    index.add_alias("machine", "MCH-014", "bada press")
    r = index.resolve("machine", "bada press")
    assert r.status == "resolved" and r.top.id == "MCH-014"


def test_empty_text_is_unknown(index):
    assert index.resolve("machine", "").status == "unknown"
