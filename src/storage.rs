//! Where a host keeps uploaded files: its own data folder, another folder (a NAS share, a second
//! drive), or an S3-compatible bucket (Amazon S3, Cloudflare R2, Backblaze B2, MinIO on a NAS...).
//! With a bucket, people download files straight from it through short-lived signed links, so big
//! communities don't use up the host's own bandwidth.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Storage {
    /// A folder for files instead of the data folder, e.g. \\nas\comms or /mnt/nas/comms.
    #[serde(default)]
    pub files_dir: Option<String>,
    /// e.g. https://s3.us-east-1.amazonaws.com, https://<account>.r2.cloudflarestorage.com, http://nas:9000
    #[serde(default)]
    pub s3_endpoint: Option<String>,
    #[serde(default)]
    pub s3_bucket: Option<String>,
    #[serde(default)]
    pub s3_region: Option<String>,
    #[serde(default)]
    pub s3_key: Option<String>,
    #[serde(default)]
    pub s3_secret: Option<String>,
    /// Use bucket.endpoint/key addresses instead of endpoint/bucket/key.
    #[serde(default)]
    pub s3_virtual_host: bool,
    /// Where the files can be read without signing (a public bucket or a CDN in front of it).
    #[serde(default)]
    pub s3_public_url: Option<String>,
}

fn some(v: &Option<String>) -> Option<&str> {
    v.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

impl Storage {
    pub fn s3(&self) -> Option<S3> {
        Some(S3 {
            endpoint: some(&self.s3_endpoint)?.trim_end_matches('/').to_string(),
            bucket: some(&self.s3_bucket)?.to_string(),
            region: some(&self.s3_region).unwrap_or("auto").to_string(),
            key: some(&self.s3_key)?.to_string(),
            secret: some(&self.s3_secret)?.to_string(),
            virtual_host: self.s3_virtual_host,
            public_url: some(&self.s3_public_url).map(|u| u.trim_end_matches('/').to_string()),
        })
    }
    pub fn dir(&self, data_dir: &std::path::Path) -> PathBuf {
        some(&self.files_dir).map(PathBuf::from).unwrap_or_else(|| data_dir.join("files"))
    }
    /// What people see in the host's info (never the keys).
    pub fn describe(&self) -> &'static str {
        if self.s3().is_some() {
            "bucket"
        } else if some(&self.files_dir).is_some() {
            "folder"
        } else {
            "host"
        }
    }
    /// Settings from the environment (for hosts run as a service, e.g. on Render or Docker).
    pub fn from_env(files_dir: Option<String>) -> Storage {
        let e = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
        Storage {
            files_dir: files_dir.or_else(|| e("COMMS_FILES_DIR")),
            s3_endpoint: e("COMMS_S3_ENDPOINT"),
            s3_bucket: e("COMMS_S3_BUCKET"),
            s3_region: e("COMMS_S3_REGION"),
            s3_key: e("COMMS_S3_KEY"),
            s3_secret: e("COMMS_S3_SECRET"),
            s3_virtual_host: e("COMMS_S3_VIRTUAL_HOST").is_some(),
            s3_public_url: e("COMMS_S3_PUBLIC_URL"),
        }
    }
}

#[derive(Clone, Debug)]
pub struct S3 {
    pub endpoint: String,
    pub bucket: String,
    pub region: String,
    pub key: String,
    pub secret: String,
    pub virtual_host: bool,
    pub public_url: Option<String>,
}

fn hmac(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(k.map(|b| b ^ 0x36));
    inner.update(data);
    let mut outer = Sha256::new();
    outer.update(k.map(|b| b ^ 0x5c));
    outer.update(inner.finalize());
    outer.finalize().into()
}

/// RFC 3986 encoding as S3 wants it; `slash` keeps / for paths.
pub fn enc(s: &str, slash: bool) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) || (slash && b == b'/') { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

/// "20130524T000000Z" from seconds since 1970.
pub fn amz_date(secs: i64) -> String {
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    // civil-from-days (Howard Hinnant)
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}{m:02}{d:02}T{:02}{:02}{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

impl S3 {
    /// (url without query, host header value, canonical path)
    fn place(&self, object: &str) -> (String, String, String) {
        let (scheme, rest) = self.endpoint.split_once("://").unwrap_or(("https", &self.endpoint));
        let (host, base) = rest.split_once('/').map(|(h, p)| (h.to_string(), format!("/{p}"))).unwrap_or((rest.to_string(), String::new()));
        let base = base.trim_end_matches('/').to_string();
        if self.virtual_host {
            let host = format!("{}.{host}", self.bucket);
            let path = format!("{base}/{}", enc(object, true));
            (format!("{scheme}://{host}{path}"), host, path)
        } else {
            let path = format!("{base}/{}/{}", enc(&self.bucket, false), enc(object, true));
            (format!("{scheme}://{host}{path}"), host, path)
        }
    }
    fn signing_key(&self, date: &str) -> [u8; 32] {
        let k = hmac(format!("AWS4{}", self.secret).as_bytes(), date.as_bytes());
        let k = hmac(&k, self.region.as_bytes());
        let k = hmac(&k, b"s3");
        hmac(&k, b"aws4_request")
    }
    /// A link anyone can use to read the object for `expires` seconds.
    pub fn presign_get(&self, object: &str, expires: u64, now: i64, extra: &[(&str, String)]) -> String {
        if let Some(p) = &self.public_url {
            return format!("{p}/{}", enc(object, true));
        }
        let (url, host, path) = self.place(object);
        let t = amz_date(now);
        let date = &t[..8];
        let scope = format!("{date}/{}/s3/aws4_request", self.region);
        let mut q: Vec<(String, String)> = vec![
            ("X-Amz-Algorithm".into(), "AWS4-HMAC-SHA256".into()),
            ("X-Amz-Credential".into(), format!("{}/{scope}", self.key)),
            ("X-Amz-Date".into(), t.clone()),
            ("X-Amz-Expires".into(), expires.to_string()),
            ("X-Amz-SignedHeaders".into(), "host".into()),
        ];
        for (k, v) in extra {
            q.push((k.to_string(), v.clone()));
        }
        q.sort();
        let query = q.iter().map(|(k, v)| format!("{}={}", enc(k, false), enc(v, false))).collect::<Vec<_>>().join("&");
        let canonical = format!("GET\n{path}\n{query}\nhost:{host}\n\nhost\nUNSIGNED-PAYLOAD");
        let sts = format!("AWS4-HMAC-SHA256\n{t}\n{scope}\n{}", hex::encode(Sha256::digest(canonical.as_bytes())));
        let sig = hex::encode(hmac(&self.signing_key(date), sts.as_bytes()));
        format!("{url}?{query}&X-Amz-Signature={sig}")
    }
    /// Headers for a signed request whose body isn't hashed (allowed over HTTPS and by S3-compatible stores).
    fn auth_headers(&self, method: &str, object: &str, now: i64) -> (String, Vec<(String, String)>) {
        let (url, host, path) = self.place(object);
        let t = amz_date(now);
        let date = &t[..8];
        let scope = format!("{date}/{}/s3/aws4_request", self.region);
        let canonical = format!("{method}\n{path}\n\nhost:{host}\nx-amz-content-sha256:UNSIGNED-PAYLOAD\nx-amz-date:{t}\n\nhost;x-amz-content-sha256;x-amz-date\nUNSIGNED-PAYLOAD");
        let sts = format!("AWS4-HMAC-SHA256\n{t}\n{scope}\n{}", hex::encode(Sha256::digest(canonical.as_bytes())));
        let sig = hex::encode(hmac(&self.signing_key(date), sts.as_bytes()));
        let auth = format!("AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature={sig}", self.key);
        (url, vec![("x-amz-content-sha256".into(), "UNSIGNED-PAYLOAD".into()), ("x-amz-date".into(), t), ("authorization".into(), auth)])
    }
    pub async fn put_file(&self, object: &str, path: &std::path::Path, size: u64, mime: &str) -> Result<(), String> {
        let (url, headers) = self.auth_headers("PUT", object, crate::db::now() / 1000);
        let f = tokio::fs::File::open(path).await.map_err(|e| e.to_string())?;
        let body = reqwest::Body::wrap_stream(tokio_util::io::ReaderStream::new(f));
        let mut req = client().put(&url).header("content-length", size).header("content-type", mime).body(body);
        for (k, v) in headers {
            req = req.header(k, v);
        }
        let r = req.send().await.map_err(|e| format!("could not reach the bucket: {e}"))?;
        if !r.status().is_success() {
            let code = r.status();
            let text = r.text().await.unwrap_or_default();
            return Err(format!("the bucket said {code}: {}", short_error(&text)));
        }
        Ok(())
    }
    pub async fn put_bytes(&self, object: &str, data: Vec<u8>) -> Result<(), String> {
        let (url, headers) = self.auth_headers("PUT", object, crate::db::now() / 1000);
        let mut req = client().put(&url).header("content-length", data.len()).body(data);
        for (k, v) in headers {
            req = req.header(k, v);
        }
        let r = req.send().await.map_err(|e| format!("could not reach the bucket: {e}"))?;
        if !r.status().is_success() {
            let code = r.status();
            return Err(format!("the bucket said {code}: {}", short_error(&r.text().await.unwrap_or_default())));
        }
        Ok(())
    }
    pub async fn delete(&self, object: &str) -> Result<(), String> {
        let (url, headers) = self.auth_headers("DELETE", object, crate::db::now() / 1000);
        let mut req = client().delete(&url);
        for (k, v) in headers {
            req = req.header(k, v);
        }
        req.send().await.map_err(|e| e.to_string())?;
        Ok(())
    }
    /// Writes, reads back and removes a small object, to check the settings.
    pub async fn check(&self) -> Result<(), String> {
        let name = format!("comms/check-{}", crate::db::random_token(6));
        self.put_bytes(&name, b"comms storage check".to_vec()).await?;
        let url = self.presign_get(&name, 60, crate::db::now() / 1000, &[]);
        let r = client().get(&url).send().await.map_err(|e| format!("could not read it back: {e}"))?;
        let ok = r.status().is_success() && r.bytes().await.map(|b| &b[..] == b"comms storage check").unwrap_or(false);
        let _ = self.delete(&name).await;
        if ok {
            Ok(())
        } else {
            Err("files could be written but not read back through a link (check the public address or the bucket's permissions)".into())
        }
    }
}

fn short_error(xml: &str) -> String {
    let pick = |tag: &str| xml.split(&format!("<{tag}>")).nth(1).and_then(|r| r.split(&format!("</{tag}>")).next()).map(str::to_string);
    pick("Message").or_else(|| pick("Code")).unwrap_or_else(|| xml.chars().take(160).collect())
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().timeout(std::time::Duration::from_secs(600)).build().unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    // The example from Amazon's documentation for signed links.
    #[test]
    fn presigned_link_matches_amazons_example() {
        let s = S3 {
            endpoint: "https://s3.amazonaws.com".into(),
            bucket: "examplebucket".into(),
            region: "us-east-1".into(),
            key: "AKIAIOSFODNN7EXAMPLE".into(),
            secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".into(),
            virtual_host: true,
            public_url: None,
        };
        let url = s.presign_get("test.txt", 86400, 1369353600, &[]);
        assert!(url.starts_with("https://examplebucket.s3.amazonaws.com/test.txt?"), "{url}");
        assert!(url.ends_with("X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"), "{url}");
    }

    #[test]
    fn dates() {
        assert_eq!(amz_date(1369353600), "20130524T000000Z");
        assert_eq!(amz_date(951782400), "20000229T000000Z");
        assert_eq!(amz_date(0), "19700101T000000Z");
    }
}
