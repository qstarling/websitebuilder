//! Reading requests field by field from a parsed [`Json`], and writing responses straight into a
//! string.
//!
//! The types here do not derive serde's traits: every derived `Deserialize` is its own copy of
//! serde_json's parser, which made the module about 250 KB against a budget of 150. One parse
//! (`crate::parse`) and these few accessors do the same work for every type, and [`ToJson`]
//! writes without building a tree first. Errors name the field's path, like `state.radius`.

use std::borrow::Cow;

use crate::parse::Json;

use crate::math::Vec3;

/// The fields of one JSON object, and where it sits in the request (for errors).
pub struct Reader<'a> {
    fields: &'a [(Cow<'a, str>, Json<'a>)],
    path: String,
}

/// Something that writes itself as JSON.
pub trait ToJson {
    fn write(&self, out: &mut String);
}

/// Writes `value` as a JSON string.
pub fn to_string(value: &dyn ToJson) -> String {
    let mut out = String::new();
    value.write(&mut out);
    out
}

/// Already-written JSON, written as it is.
pub struct Raw(pub String);

impl ToJson for Raw {
    fn write(&self, out: &mut String) {
        out.push_str(&self.0);
    }
}

impl ToJson for f64 {
    /// The shortest form that reads back the same. Every number is checked to be finite before it gets here; one
    /// that is not would be written `null`, as serde_json writes it.
    fn write(&self, out: &mut String) {
        if self.is_finite() {
            out.push_str(zmij::Buffer::new().format_finite(*self));
        } else {
            out.push_str("null");
        }
    }
}

impl ToJson for u32 {
    fn write(&self, out: &mut String) {
        out.push_str(&self.to_string());
    }
}

impl ToJson for bool {
    fn write(&self, out: &mut String) {
        out.push_str(if *self { "true" } else { "false" });
    }
}

impl ToJson for str {
    fn write(&self, out: &mut String) {
        out.push('"');
        for c in self.chars() {
            match c {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                // `<` too, so the output can never close a script element it is pasted into.
                c if (c as u32) < 0x20 || c == '<' => {
                    let code = c as u32;
                    out.push_str("\\u00");
                    out.push(char::from_digit(code >> 4, 16).unwrap_or('0'));
                    out.push(char::from_digit(code & 15, 16).unwrap_or('0'));
                }
                c => out.push(c),
            }
        }
        out.push('"');
    }
}

impl ToJson for String {
    fn write(&self, out: &mut String) {
        self.as_str().write(out);
    }
}

impl<T: ToJson + ?Sized> ToJson for &T {
    fn write(&self, out: &mut String) {
        (**self).write(out);
    }
}

impl<T: ToJson> ToJson for Option<T> {
    fn write(&self, out: &mut String) {
        match self {
            Some(value) => value.write(out),
            None => out.push_str("null"),
        }
    }
}

impl<T: ToJson> ToJson for [T] {
    fn write(&self, out: &mut String) {
        out.push('[');
        for (i, item) in self.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            item.write(out);
        }
        out.push(']');
    }
}

impl<T: ToJson, const N: usize> ToJson for [T; N] {
    fn write(&self, out: &mut String) {
        self.as_slice().write(out);
    }
}

impl<T: ToJson> ToJson for Vec<T> {
    fn write(&self, out: &mut String) {
        self.as_slice().write(out);
    }
}

/// A JSON object being written: `object(out).field("a", &1.0).end()`.
pub struct Object<'a> {
    out: &'a mut String,
    empty: bool,
}

pub fn object(out: &mut String) -> Object<'_> {
    out.push('{');
    Object { out, empty: true }
}

impl Object<'_> {
    pub fn field(mut self, key: &str, value: &dyn ToJson) -> Self {
        if !self.empty {
            self.out.push(',');
        }
        self.empty = false;
        key.write(self.out);
        self.out.push(':');
        value.write(self.out);
        self
    }

    pub fn end(self) {
        self.out.push('}');
    }
}

/// A number as JSON writes it: the shortest form that reads back the same, or a word for one that is not finite.
pub fn show(value: f64) -> String {
    if value.is_finite() {
        // As people write whole numbers in a message: 10, not 10.0.
        let text = zmij::Buffer::new().format_finite(value).to_owned();
        text.strip_suffix(".0").map_or(text.clone(), str::to_owned)
    } else {
        "a non-finite number".into()
    }
}

impl<'a> Reader<'a> {
    pub fn new(value: &'a Json<'a>, path: &str) -> Result<Self, String> {
        match value {
            Json::Object(fields) => Ok(Reader {
                fields,
                path: path.into(),
            }),
            _ => Err(format!(
                "{} must be an object.",
                if path.is_empty() { "The request" } else { path }
            )),
        }
    }

    /// The path of a field, for errors.
    pub fn name(&self, key: &str) -> String {
        if self.path.is_empty() {
            key.into()
        } else {
            format!("{}.{key}", self.path)
        }
    }

    /// A field's value; `null` counts as missing, as an optional field left out.
    pub fn get(&self, key: &str) -> Option<&'a Json<'a>> {
        self.fields
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v)
            .filter(|v| !v.is_null())
    }

    fn required(&self, key: &str) -> Result<&'a Json<'a>, String> {
        self.get(key).ok_or_else(|| format!("{} is missing.", self.name(key)))
    }

    /// Refuses fields outside `known`, for objects the document author writes, where a typo should not pass.
    pub fn only(&self, known: &[&str]) -> Result<(), String> {
        match self
            .fields
            .iter()
            .map(|(key, _)| key)
            .find(|key| !known.contains(&key.as_ref()))
        {
            Some(key) => Err(format!("{} is not a known field.", self.name(key))),
            None => Ok(()),
        }
    }

    pub fn opt_f64(&self, key: &str) -> Result<Option<f64>, String> {
        self.get(key)
            .map(|v| {
                v.as_f64()
                    .ok_or_else(|| format!("{} must be a number.", self.name(key)))
            })
            .transpose()
    }

    pub fn f64(&self, key: &str) -> Result<f64, String> {
        self.opt_f64(key)?
            .ok_or_else(|| format!("{} is missing.", self.name(key)))
    }

    pub fn opt_bool(&self, key: &str) -> Result<Option<bool>, String> {
        self.get(key)
            .map(|v| {
                v.as_bool()
                    .ok_or_else(|| format!("{} must be true or false.", self.name(key)))
            })
            .transpose()
    }

    pub fn bool_or(&self, key: &str, default: bool) -> Result<bool, String> {
        Ok(self.opt_bool(key)?.unwrap_or(default))
    }

    pub fn str(&self, key: &str) -> Result<&'a str, String> {
        self.required(key)?
            .as_str()
            .ok_or_else(|| format!("{} must be a string.", self.name(key)))
    }

    pub fn array(&self, key: &str) -> Result<&'a [Json<'a>], String> {
        self.required(key)?
            .as_array()
            .ok_or_else(|| format!("{} must be an array.", self.name(key)))
    }

    /// An array that may be left out, which reads as empty.
    pub fn list(&self, key: &str) -> Result<&'a [Json<'a>], String> {
        match self.get(key) {
            None => Ok(&[]),
            Some(_) => self.array(key),
        }
    }

    /// `n` numbers.
    pub fn numbers<const N: usize>(&self, key: &str) -> Result<[f64; N], String> {
        numbers(self.required(key)?, &self.name(key))
    }

    pub fn opt_vec3(&self, key: &str) -> Result<Option<Vec3>, String> {
        self.get(key).map(|v| numbers(v, &self.name(key))).transpose()
    }

    pub fn vec3(&self, key: &str) -> Result<Vec3, String> {
        self.numbers(key)
    }

    pub fn child(&self, key: &str) -> Result<Reader<'a>, String> {
        Reader::new(self.required(key)?, &self.name(key))
    }

    pub fn opt_child(&self, key: &str) -> Result<Option<Reader<'a>>, String> {
        self.get(key).map(|v| Reader::new(v, &self.name(key))).transpose()
    }
}

/// Exactly `N` numbers in an array.
pub fn numbers<const N: usize>(value: &Json, name: &str) -> Result<[f64; N], String> {
    let items = value.as_array().filter(|items| items.len() == N);
    let mut out = [0.0; N];
    for (slot, item) in out.iter_mut().zip(items.into_iter().flatten()) {
        *slot = item.as_f64().ok_or_else(|| format!("{name} must be {N} numbers."))?;
    }
    if items.is_none() {
        return Err(format!("{name} must be {N} numbers."));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse::parse;
    use serde_json::json;

    #[test]
    fn reads_fields_and_names_the_bad_ones() {
        let text = r#"{ "a": 1.5, "b": true, "s": "x", "v": [1, 2, 3], "o": { "n": "no" }, "z": null }"#;
        let value = parse(text.as_bytes()).unwrap();
        let reader = Reader::new(&value, "req").unwrap();
        assert_eq!(reader.f64("a"), Ok(1.5));
        assert_eq!(reader.opt_f64("z"), Ok(None));
        assert_eq!(reader.bool_or("missing", true), Ok(true));
        assert_eq!(reader.str("s"), Ok("x"));
        assert_eq!(reader.vec3("v"), Ok([1.0, 2.0, 3.0]));
        assert_eq!(reader.list("missing").map(<[Json]>::len), Ok(0));
        assert_eq!(reader.f64("s"), Err("req.s must be a number.".into()));
        assert_eq!(reader.f64("nope"), Err("req.nope is missing.".into()));
        assert_eq!(reader.numbers::<2>("v"), Err("req.v must be 2 numbers.".into()));
        assert_eq!(
            reader.child("o").unwrap().f64("n"),
            Err("req.o.n must be a number.".into())
        );
        assert_eq!(reader.only(&["a", "b"]), Err("req.s is not a known field.".into()));
        assert!(Reader::new(&Json::Array(vec![]), "").is_err());
    }

    #[test]
    fn writes_json_that_reads_back() {
        let mut out = String::new();
        object(&mut out)
            .field("n", &1.5)
            .field("t", &true)
            .field("s", &"a\"b\\c\n</script>")
            .field("v", &[1.0, 2.0])
            .field("none", &None::<f64>)
            .field("list", &vec![String::from("x")])
            .field("raw", &Raw("{}".into()))
            .end();
        assert!(!out.contains('<'));
        let back: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(
            back,
            json!({ "n": 1.5, "t": true, "s": "a\"b\\c\n</script>", "v": [1.0, 2.0], "none": null, "list": ["x"], "raw": {} })
        );
        assert_eq!(to_string(&f64::NAN), "null");
        assert_eq!(to_string(&3u32), "3");
    }

    #[test]
    fn shows_numbers_without_formatting_floats_itself() {
        assert_eq!(show(1.5), "1.5");
        assert_eq!(show(-10.0), "-10");
        assert_eq!(show(f64::NAN), "a non-finite number");
    }
}
