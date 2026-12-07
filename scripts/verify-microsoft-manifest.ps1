# Development build helper for verifying Microsoft's signed JSON manifests.
param([Parameter(Mandatory=$true)][string]$Path)
$ErrorActionPreference = 'Stop'
$signaturePath = Join-Path (Split-Path -Parent $Path) 'catalog-signature.json'
$signature = ConvertFrom-Json -InputObject ([System.IO.File]::ReadAllText($signaturePath))
$certificate = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2(,[Convert]::FromBase64String($signature.keyInfo.x509Data[0]))
$chain = New-Object System.Security.Cryptography.X509Certificates.X509Chain
foreach ($encoded in $signature.keyInfo.x509Data | Select-Object -Skip 1) { $chain.ChainPolicy.ExtraStore.Add((New-Object System.Security.Cryptography.X509Certificates.X509Certificate2(,[Convert]::FromBase64String($encoded)))) }
$chain.ChainPolicy.RevocationMode = [System.Security.Cryptography.X509Certificates.X509RevocationMode]::Online
$validChain = $chain.Build($certificate)
$rsa = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPublicKey($certificate)
$validSignature = $rsa.VerifyHash([Convert]::FromBase64String($signature.signInfo.digestValue),[Convert]::FromBase64String($signature.signatureValue),[System.Security.Cryptography.HashAlgorithmName]::SHA256,[System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
[pscustomobject]@{ Subject=$certificate.Subject; Issuer=$certificate.Issuer; ChainValid=$validChain; SignatureValid=$validSignature; ChainStatus=($chain.ChainStatus | ForEach-Object { $_.Status.ToString() }) -join ','; Digest=$signature.signInfo.digestValue } | ConvertTo-Json -Compress
if (-not $validChain -or -not $validSignature -or $certificate.Subject -notmatch 'CN=Microsoft Corporation') { exit 1 }
