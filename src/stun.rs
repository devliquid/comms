//! A tiny STUN server (RFC 5389 Binding only), so calls can find their public address
//! without asking a third party. It answers "this is the address and port I see you from".

use tokio::net::UdpSocket;

const COOKIE: u32 = 0x2112_A442;

pub fn answer(req: &[u8], from: std::net::SocketAddr) -> Option<Vec<u8>> {
    if req.len() < 20 || u16::from_be_bytes([req[0], req[1]]) != 0x0001 || u32::from_be_bytes([req[4], req[5], req[6], req[7]]) != COOKIE {
        return None;
    }
    let txid = &req[8..20];
    let mut attr = vec![];
    let port = from.port() ^ (COOKIE >> 16) as u16;
    match from.ip() {
        std::net::IpAddr::V4(ip) => {
            let x = u32::from(ip) ^ COOKIE;
            attr.extend_from_slice(&[0x00, 0x20, 0x00, 0x08, 0x00, 0x01]);
            attr.extend_from_slice(&port.to_be_bytes());
            attr.extend_from_slice(&x.to_be_bytes());
        }
        std::net::IpAddr::V6(ip) => {
            let mut key = COOKIE.to_be_bytes().to_vec();
            key.extend_from_slice(txid);
            let b: Vec<u8> = ip.octets().iter().zip(key.iter()).map(|(a, k)| a ^ k).collect();
            attr.extend_from_slice(&[0x00, 0x20, 0x00, 0x14, 0x00, 0x02]);
            attr.extend_from_slice(&port.to_be_bytes());
            attr.extend_from_slice(&b);
        }
    }
    let mut out = vec![0x01, 0x01];
    out.extend_from_slice(&(attr.len() as u16).to_be_bytes());
    out.extend_from_slice(&COOKIE.to_be_bytes());
    out.extend_from_slice(txid);
    out.extend_from_slice(&attr);
    Some(out)
}

pub async fn run(port: u16) {
    let sock = match UdpSocket::bind(("0.0.0.0", port)).await {
        Ok(s) => s,
        Err(e) => {
            eprintln!("STUN: could not use UDP port {port}: {e} (calls between different networks may not connect)");
            return;
        }
    };
    let mut buf = [0u8; 1500];
    loop {
        if let Ok((n, from)) = sock.recv_from(&mut buf).await {
            if let Some(reply) = answer(&buf[..n], from) {
                let _ = sock.send_to(&reply, from).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn answers_binding_request() {
        let mut req = vec![0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xA4, 0x42];
        req.extend_from_slice(&[7u8; 12]);
        let r = super::answer(&req, "1.2.3.4:5000".parse().unwrap()).unwrap();
        assert_eq!(&r[0..2], &[0x01, 0x01]);
        assert_eq!(u16::from_be_bytes([r[26], r[27]]), 5000 ^ 0x2112);
        assert_eq!(&r[28..32], &[1 ^ 0x21, 2 ^ 0x12, 3 ^ 0xA4, 4 ^ 0x42]);
        assert!(super::answer(&[0u8; 10], "1.2.3.4:1".parse().unwrap()).is_none());
    }
}
