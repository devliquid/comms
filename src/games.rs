//! Game servers in a space: live status (players, map, version) and an admin console.
//! Status: Minecraft's server list ping, or the Steam server query (A2S) that Valheim, 7 Days to
//! Die, ARK, Rust, Counter-Strike and many others answer. Console: Source RCON (Minecraft, ARK,
//! Counter-Strike, Project Zomboid...) or the telnet console of 7 Days to Die.

use serde_json::{json, Value};
use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpStream, UdpSocket};

const WAIT: Duration = Duration::from_secs(3);

/// Finds the address, and refuses this computer's own and private network addresses unless the
/// host allows them (a host on a home network usually does; a public one shouldn't).
pub async fn resolve(host: &str, port: u16, allow_private: bool) -> Result<SocketAddr, String> {
    let host = host.trim().trim_start_matches('[').trim_end_matches(']');
    if host.is_empty() || port == 0 {
        return Err("no address".into());
    }
    let all: Vec<SocketAddr> = tokio::time::timeout(WAIT, tokio::net::lookup_host((host, port)))
        .await
        .map_err(|_| "the name lookup took too long".to_string())?
        .map_err(|_| format!("can't find {host}"))?
        .collect();
    // Most game servers listen on IPv4 only, so that comes first when a name has both.
    let addr = *all.iter().find(|a| a.is_ipv4()).or(all.first()).ok_or_else(|| format!("can't find {host}"))?;
    if !allow_private && all.iter().any(|a| !public(a.ip())) {
        return Err("this host doesn't allow servers on private or local network addresses".into());
    }
    if !allow_private && !public(addr.ip()) {
        return Err("this host doesn't allow servers on private or local network addresses".into());
    }
    Ok(addr)
}

pub fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => !(v.is_private() || v.is_loopback() || v.is_link_local() || v.is_unspecified() || v.is_broadcast() || v.is_documentation() || v.octets()[0] == 100 && (v.octets()[1] & 0xc0) == 64 || v.octets()[0] >= 224),
        IpAddr::V6(v) => {
            if let Some(m) = v.to_ipv4_mapped() {
                return public(IpAddr::V4(m));
            }
            let s = v.segments();
            !(v.is_loopback() || v.is_unspecified() || (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfe80 || (s[0] & 0xff00) == 0xff00)
        }
    }
}

// ---------- Minecraft (Java edition) server list ping ----------

fn varint(mut v: i32, out: &mut Vec<u8>) {
    loop {
        let mut b = (v & 0x7f) as u8;
        v = ((v as u32) >> 7) as i32;
        if v != 0 {
            b |= 0x80;
        }
        out.push(b);
        if v == 0 {
            break;
        }
    }
}

async fn read_varint(s: &mut TcpStream) -> Result<i32, String> {
    let mut v: i32 = 0;
    for i in 0..5 {
        let b = s.read_u8().await.map_err(|e| e.to_string())?;
        v |= ((b & 0x7f) as i32) << (7 * i);
        if b & 0x80 == 0 {
            return Ok(v);
        }
    }
    Err("bad reply".into())
}

fn mc_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Object(o) => {
            let mut t = o.get("text").and_then(|x| x.as_str()).unwrap_or("").to_string();
            if let Some(Value::Array(extra)) = o.get("extra") {
                for e in extra {
                    t.push_str(&mc_text(e));
                }
            }
            t
        }
        Value::Array(a) => a.iter().map(mc_text).collect(),
        _ => String::new(),
    }
}

/// Removes Minecraft's § colour codes.
fn plain(s: &str) -> String {
    let mut out = String::new();
    let mut skip = false;
    for c in s.chars() {
        if skip {
            skip = false;
        } else if c == '§' {
            skip = true;
        } else {
            out.push(c);
        }
    }
    out.trim().to_string()
}

pub async fn minecraft(addr: SocketAddr, host_name: &str) -> Result<Value, String> {
    let start = Instant::now();
    let go = async {
        let mut s = TcpStream::connect(addr).await.map_err(|_| "offline".to_string())?;
        let mut body = vec![0u8];
        varint(-1, &mut body);
        varint(host_name.len() as i32, &mut body);
        body.extend_from_slice(host_name.as_bytes());
        body.extend_from_slice(&addr.port().to_be_bytes());
        varint(1, &mut body);
        let mut pkt = vec![];
        varint(body.len() as i32, &mut pkt);
        pkt.extend(body);
        pkt.extend([1u8, 0u8]); // status request
        s.write_all(&pkt).await.map_err(|e| e.to_string())?;
        let _len = read_varint(&mut s).await?;
        let id = read_varint(&mut s).await?;
        if id != 0 {
            return Err("not a Minecraft server".to_string());
        }
        let n = read_varint(&mut s).await?;
        if !(0..=1_000_000).contains(&n) {
            return Err("bad reply".into());
        }
        let mut buf = vec![0u8; n as usize];
        s.read_exact(&mut buf).await.map_err(|e| e.to_string())?;
        serde_json::from_slice::<Value>(&buf).map_err(|_| "bad reply".to_string())
    };
    let v = tokio::time::timeout(WAIT, go).await.map_err(|_| "no answer".to_string())??;
    let players: Vec<String> = v["players"]["sample"].as_array().map(|a| a.iter().filter_map(|p| p["name"].as_str().map(plain)).collect()).unwrap_or_default();
    Ok(json!({
        "online": true, "ping": start.elapsed().as_millis() as u64,
        "name": plain(&mc_text(&v["description"])), "players": v["players"]["online"].as_i64().unwrap_or(0), "max": v["players"]["max"].as_i64().unwrap_or(0),
        "version": plain(v["version"]["name"].as_str().unwrap_or("")), "map": "", "names": players,
    }))
}

// ---------- Steam server query (A2S_INFO, A2S_PLAYER) ----------

struct Rd<'a>(&'a [u8], usize);
impl Rd<'_> {
    fn u8(&mut self) -> Option<u8> {
        let b = *self.0.get(self.1)?;
        self.1 += 1;
        Some(b)
    }
    fn i16(&mut self) -> Option<i16> {
        Some(i16::from_le_bytes([self.u8()?, self.u8()?]))
    }
    fn f32(&mut self) -> Option<f32> {
        Some(f32::from_le_bytes([self.u8()?, self.u8()?, self.u8()?, self.u8()?]))
    }
    fn i32(&mut self) -> Option<i32> {
        Some(i32::from_le_bytes([self.u8()?, self.u8()?, self.u8()?, self.u8()?]))
    }
    fn str(&mut self) -> Option<String> {
        let rest = self.0.get(self.1..)?;
        let end = rest.iter().position(|b| *b == 0)?;
        let s = String::from_utf8_lossy(&rest[..end]).to_string();
        self.1 += end + 1;
        Some(s)
    }
}

async fn a2s(sock: &UdpSocket, req: &[u8], want: u8) -> Result<Vec<u8>, String> {
    let mut req = req.to_vec();
    for _ in 0..3 {
        sock.send(&req).await.map_err(|e| e.to_string())?;
        let mut buf = vec![0u8; 1400];
        let n = tokio::time::timeout(WAIT, sock.recv(&mut buf)).await.map_err(|_| "no answer".to_string())?.map_err(|_| "offline".to_string())?;
        buf.truncate(n);
        if buf.len() < 5 || buf[..4] != [0xff; 4] {
            return Err("not a game server".into());
        }
        if buf[4] == 0x41 && buf.len() >= 9 {
            // a challenge: ask again with it
            let base_len = if want == 0x49 { 25 } else { 5 };
            req.truncate(base_len);
            req.extend_from_slice(&buf[5..9]);
            continue;
        }
        if buf[4] == want {
            return Ok(buf);
        }
        return Err("not a game server".into());
    }
    Err("no answer".into())
}

/// Any other server: whether its port takes a connection, and how fast.
pub async fn tcp(addr: SocketAddr) -> Result<Value, String> {
    let start = std::time::Instant::now();
    match tokio::time::timeout(WAIT, tokio::net::TcpStream::connect(addr)).await {
        Ok(Ok(_)) => Ok(json!({"online": true, "ping": start.elapsed().as_millis() as u64})),
        Ok(Err(_)) => Err("offline".into()),
        Err(_) => Err("no answer".into()),
    }
}

pub async fn steam(addr: SocketAddr) -> Result<Value, String> {
    let start = Instant::now();
    let sock = UdpSocket::bind(if addr.is_ipv4() { "0.0.0.0:0" } else { "[::]:0" }).await.map_err(|e| e.to_string())?;
    sock.connect(addr).await.map_err(|e| e.to_string())?;
    let mut q = vec![0xff, 0xff, 0xff, 0xff, 0x54];
    q.extend_from_slice(b"Source Engine Query\0");
    let r = a2s(&sock, &q, 0x49).await?;
    let ping = start.elapsed().as_millis() as u64;
    let mut d = Rd(&r, 5);
    let bad = || "bad reply".to_string();
    d.u8().ok_or_else(bad)?; // protocol
    let name = d.str().ok_or_else(bad)?;
    let map = d.str().ok_or_else(bad)?;
    let _folder = d.str().ok_or_else(bad)?;
    let game = d.str().ok_or_else(bad)?;
    d.i16().ok_or_else(bad)?;
    let players = d.u8().ok_or_else(bad)? as i64;
    let max = d.u8().ok_or_else(bad)? as i64;
    let bots = d.u8().ok_or_else(bad)? as i64;
    d.u8();
    d.u8();
    let password = d.u8().unwrap_or(0) == 1;
    d.u8();
    let version = d.str().unwrap_or_default();
    // Player names (some games leave them out).
    let mut names = vec![];
    if players > 0 {
        if let Ok(p) = a2s(&sock, &[0xff, 0xff, 0xff, 0xff, 0x55, 0xff, 0xff, 0xff, 0xff], 0x44).await {
            let mut d = Rd(&p, 5);
            let n = d.u8().unwrap_or(0);
            for _ in 0..n {
                d.u8();
                let Some(nm) = d.str() else { break };
                if d.i32().is_none() || d.f32().is_none() {
                    break;
                }
                if !nm.trim().is_empty() {
                    names.push(nm);
                }
            }
        }
    }
    Ok(json!({"online": true, "ping": ping, "name": name, "map": map, "game": game, "players": players - bots.min(players), "bots": bots, "max": max, "version": version, "password": password, "names": names}))
}

// ---------- Source RCON ----------

async fn rcon_packet(s: &mut TcpStream, id: i32, kind: i32, body: &str) -> Result<(), String> {
    let mut p = vec![];
    p.extend_from_slice(&(10 + body.len() as i32).to_le_bytes());
    p.extend_from_slice(&id.to_le_bytes());
    p.extend_from_slice(&kind.to_le_bytes());
    p.extend_from_slice(body.as_bytes());
    p.extend_from_slice(&[0, 0]);
    s.write_all(&p).await.map_err(|e| e.to_string())
}

async fn rcon_read(s: &mut TcpStream) -> Result<(i32, i32, String), String> {
    let len = s.read_i32_le().await.map_err(|_| "the server closed the connection".to_string())?;
    if !(10..=1_000_000).contains(&len) {
        return Err("bad reply".into());
    }
    let mut b = vec![0u8; len as usize];
    s.read_exact(&mut b).await.map_err(|e| e.to_string())?;
    let id = i32::from_le_bytes([b[0], b[1], b[2], b[3]]);
    let kind = i32::from_le_bytes([b[4], b[5], b[6], b[7]]);
    let body = String::from_utf8_lossy(&b[8..b.len().saturating_sub(2)]).to_string();
    Ok((id, kind, body))
}

pub async fn rcon(addr: SocketAddr, password: &str, command: &str) -> Result<String, String> {
    let go = async {
        let mut s = TcpStream::connect(addr).await.map_err(|_| "can't reach the console port".to_string())?;
        rcon_packet(&mut s, 1, 3, password).await?;
        loop {
            let (id, kind, _) = rcon_read(&mut s).await?;
            if kind == 2 {
                if id == -1 {
                    return Err("the console password is wrong".to_string());
                }
                break;
            }
        }
        rcon_packet(&mut s, 2, 2, command).await?;
        // A blank packet after the command marks the end of long, split answers.
        rcon_packet(&mut s, 3, 0, "").await?;
        let mut out = String::new();
        loop {
            match tokio::time::timeout(Duration::from_millis(1500), rcon_read(&mut s)).await {
                Ok(Ok((3, _, _))) => break,
                Ok(Ok((_, _, body))) => out.push_str(&body),
                Ok(Err(_)) | Err(_) => break,
            }
        }
        Ok(out)
    };
    tokio::time::timeout(Duration::from_secs(10), go).await.map_err(|_| "the console didn't answer".to_string())?
}

// ---------- 7 Days to Die telnet console ----------

pub async fn telnet(addr: SocketAddr, password: &str, command: &str) -> Result<String, String> {
    let go = async {
        let mut s = TcpStream::connect(addr).await.map_err(|_| "can't reach the console port".to_string())?;
        let mut all = Vec::new();
        let mut buf = [0u8; 4096];
        let read_for = |ms: u64| Duration::from_millis(ms);
        // The greeting (it may ask for a password)
        loop {
            match tokio::time::timeout(read_for(700), s.read(&mut buf)).await {
                Ok(Ok(0)) => return Err("the server closed the connection".to_string()),
                Ok(Ok(n)) => all.extend_from_slice(&buf[..n]),
                _ => break,
            }
        }
        if String::from_utf8_lossy(&all).to_lowercase().contains("password") {
            s.write_all(format!("{password}\r\n").as_bytes()).await.map_err(|e| e.to_string())?;
            all.clear();
            loop {
                match tokio::time::timeout(read_for(700), s.read(&mut buf)).await {
                    Ok(Ok(0)) => return Err("the console password is wrong".to_string()),
                    Ok(Ok(n)) => all.extend_from_slice(&buf[..n]),
                    _ => break,
                }
            }
            let t = String::from_utf8_lossy(&all).to_lowercase();
            if t.contains("incorrect") || t.contains("wrong") {
                return Err("the console password is wrong".to_string());
            }
        }
        s.write_all(format!("{command}\r\n").as_bytes()).await.map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        let started = Instant::now();
        loop {
            match tokio::time::timeout(read_for(1200), s.read(&mut buf)).await {
                Ok(Ok(0)) => break,
                Ok(Ok(n)) => out.extend_from_slice(&buf[..n]),
                _ => break,
            }
            if started.elapsed() > Duration::from_secs(8) {
                break;
            }
        }
        let _ = s.write_all(b"exit\r\n").await;
        Ok(String::from_utf8_lossy(&out).replace('\r', ""))
    };
    tokio::time::timeout(Duration::from_secs(15), go).await.map_err(|_| "the console didn't answer".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_addresses() {
        for a in ["127.0.0.1", "10.1.2.3", "192.168.0.10", "172.16.5.5", "169.254.1.1", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:192.168.1.1", "0.0.0.0"] {
            assert!(!public(a.parse().unwrap()), "{a}");
        }
        for a in ["8.8.8.8", "203.0.114.1", "2606:4700::1111"] {
            assert!(public(a.parse().unwrap()), "{a}");
        }
    }
    #[test]
    fn colour_codes() {
        assert_eq!(plain("§aHello §lWorld"), "Hello World");
    }
}
