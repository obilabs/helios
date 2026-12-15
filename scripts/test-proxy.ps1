# Test Transparent Proxy - PowerShell Version

$HELIOS_API = "http://localhost:3001"

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "🧪 TRANSPARENT PROXY TEST - FULL WORKFLOW" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

# Step 1: Login
Write-Host "Step 1: Sign in (session cookie)" -ForegroundColor Yellow
Write-Host "------------------------------------------------------------"

$LoginEmail = "mike@obilabs.dev"
Write-Host "Enter password for $LoginEmail : " -NoNewline
$LoginPassword = Read-Host -AsSecureString
$LoginPasswordPlain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($LoginPassword))

$LoginBody = @{
    email = $LoginEmail
    password = $LoginPasswordPlain
} | ConvertTo-Json

try {
    # The session cookie is kept in $HeliosSession and sent on every call below.
    $null = Invoke-RestMethod -Uri "$HELIOS_API/api/auth/sign-in/email" -Method Post -Body $LoginBody -ContentType "application/json" -SessionVariable HeliosSession

    Write-Host "✅ Signed in" -ForegroundColor Green
    Write-Host ""
} catch {
    Write-Host "❌ Login failed!" -ForegroundColor Red
    Write-Host $_.Exception.Message
    exit 1
}

# Step 2: Test health check
Write-Host "Step 2: Test health check" -ForegroundColor Yellow
Write-Host "------------------------------------------------------------"
$Health = Invoke-RestMethod -Uri "$HELIOS_API/health"
Write-Host ($Health | ConvertTo-Json)
Write-Host ""

# Step 3: Test transparent proxy - List Users
Write-Host "Step 3: Test Transparent Proxy - List Google Workspace Users" -ForegroundColor Yellow
Write-Host "------------------------------------------------------------"
Write-Host "Calling: GET /api/v1/google/admin/directory/v1/users?maxResults=5"
Write-Host ""

try {
    $UsersResponse = Invoke-RestMethod -Uri "$HELIOS_API/api/v1/google/admin/directory/v1/users?maxResults=5" -WebSession $HeliosSession

    Write-Host "✅ SUCCESS - Proxy returned Google Workspace data!" -ForegroundColor Green

    if ($UsersResponse.users) {
        Write-Host "Users returned: $($UsersResponse.users.Count)" -ForegroundColor Green
        Write-Host ""
        Write-Host "First few users:" -ForegroundColor Cyan
        $UsersResponse.users | Select-Object -First 3 | ForEach-Object {
            Write-Host "  - $($_.primaryEmail) ($($_.name.fullName))" -ForegroundColor Gray
        }
    }
    Write-Host ""
} catch {
    Write-Host "❌ Proxy request failed" -ForegroundColor Red
    Write-Host $_.Exception.Message

    if ($_.Exception.Response) {
        $reader = New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream())
        $responseBody = $reader.ReadToEnd()
        Write-Host "Response: $responseBody" -ForegroundColor Red
    }
    Write-Host ""
}

# Step 4: Test proxy - Get specific user
Write-Host "Step 4: Test Proxy - Get Specific User" -ForegroundColor Yellow
Write-Host "------------------------------------------------------------"
Write-Host "Calling: GET /api/v1/google/admin/directory/v1/users/$LoginEmail"
Write-Host ""

try {
    $UserResponse = Invoke-RestMethod -Uri "$HELIOS_API/api/v1/google/admin/directory/v1/users/$LoginEmail" -WebSession $HeliosSession

    Write-Host "✅ SUCCESS - Got user details!" -ForegroundColor Green
    Write-Host "Email: $($UserResponse.primaryEmail)" -ForegroundColor Gray
    Write-Host "Name: $($UserResponse.name.fullName)" -ForegroundColor Gray
    Write-Host "Google ID: $($UserResponse.id)" -ForegroundColor Gray
    Write-Host "Suspended: $($UserResponse.suspended)" -ForegroundColor Gray
    Write-Host "OU Path: $($UserResponse.orgUnitPath)" -ForegroundColor Gray
    Write-Host ""
} catch {
    Write-Host "⚠️  User not found in Google Workspace (may be local-only user)" -ForegroundColor Yellow
    Write-Host ""
}

# Summary
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "📊 TEST SUMMARY" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "✅ Tests completed!" -ForegroundColor Green
Write-Host ""
Write-Host "📋 Next Steps:" -ForegroundColor Yellow
Write-Host ""
Write-Host "1. Check Swagger UI in browser:" -ForegroundColor White
Write-Host "   http://localhost:3001/api/v1/docs" -ForegroundColor Cyan
Write-Host ""
Write-Host "2. Check audit logs in database:" -ForegroundColor White
Write-Host '   docker exec helios_postgres psql -U postgres -d helios -c "SELECT action, actor_type, outcome, created_at FROM audit_logs WHERE action LIKE '"'"'google_api.%'"'"' ORDER BY chain_seq DESC LIMIT 5;"' -ForegroundColor Cyan
Write-Host ""
Write-Host "3. Check synced users:" -ForegroundColor White
Write-Host '   docker exec helios_postgres psql -U postgres -d helios -c "SELECT email, google_workspace_id, platforms FROM organization_users WHERE google_workspace_id IS NOT NULL LIMIT 5;"' -ForegroundColor Cyan
Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
