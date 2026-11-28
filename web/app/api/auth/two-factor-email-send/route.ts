import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import pool from '@/lib/db';
import { AuthService } from '@/lib/auth';
import { AuditLogService } from '@/lib/audit';
import { EmailService } from '@/lib/mail';

function maskEmail(email: string): string {
  if (!email || !email.includes('@')) return email;
  const [localPart, domain] = email.split('@');
  if (localPart.length <= 2) {
    return `${localPart[0]}*@${domain}`;
  }
  const first = localPart[0];
  const last = localPart[localPart.length - 1];
  const masked = first + '*'.repeat(Math.max(3, localPart.length - 2)) + last;
  return `${masked}@${domain}`;
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { temp_token } = body;

    if (!temp_token) {
      return NextResponse.json(
        { success: false, message: 'Authentication challenge expired. Please sign in again.' },
        { status: 401 }
      );
    }

    const payload = AuthService.verifyTemp2FAToken(temp_token);
    if (!payload || !payload.userId) {
      return NextResponse.json(
        { success: false, message: '2FA session expired. Please sign in again.' },
        { status: 401 }
      );
    }

    const clientIp = req.headers.get('x-forwarded-for') || '127.0.0.1';

    // Retrieve user
    const userRes = await pool.query(
      `SELECT id, name, email, email_2fa_last_sent_at 
       FROM users 
       WHERE id = $1 
       LIMIT 1`,
      [payload.userId]
    );

    if (userRes.rows.length === 0) {
      return NextResponse.json({ success: false, message: 'User account not found.' }, { status: 404 });
    }

    const user = userRes.rows[0];

    // Enforce 60-second cooldown rate limit
    if (user.email_2fa_last_sent_at) {
      const elapsedSeconds = Math.floor((Date.now() - new Date(user.email_2fa_last_sent_at).getTime()) / 1000);
      if (elapsedSeconds < 60) {
        return NextResponse.json(
          {
            success: false,
            message: `Please wait ${60 - elapsedSeconds}s before requesting a new code.`,
            retryAfter: 60 - elapsedSeconds,
          },
          { status: 429 }
        );
      }
    }

    // Generate cryptographically secure 6-digit OTP code (100000 - 999999)
    const otpCode = crypto.randomInt(100000, 1000000).toString();

    // Store in PostgreSQL with a 10-minute validity window
    await pool.query(
      `UPDATE users 
       SET email_2fa_code = $1, 
           email_2fa_expires_at = NOW() + INTERVAL '10 minutes', 
           email_2fa_last_sent_at = NOW() 
       WHERE id = $2`,
      [otpCode, user.id]
    );

    // Dispatch the security email via Resend
    const dispatchResult = await EmailService.sendTwoFactorOtp({
      to: user.email,
      userName: user.name,
      otpCode,
      clientIp,
    });

    const masked = maskEmail(user.email);

    // Record Immutable Audit Log
    await AuditLogService.record({
      eventType: 'auth.2fa_email_dispatched',
      description: `Email 2FA OTP code dispatched to [${user.email}].`,
      userId: user.id,
      severity: 'info',
      payload: { ip: clientIp, deliveredTo: dispatchResult.deliveredTo },
      ipAddress: clientIp,
    });

    return NextResponse.json({
      success: true,
      message: `A 6-digit verification code has been sent to ${masked}.`,
      maskedEmail: masked,
      expiresIn: 600,
      cooldown: 60,
      sandboxNotice: dispatchResult.sandboxNotice,
      // For testing demo accounts without custom domain:
      demoHint: process.env.NODE_ENV !== 'production' || dispatchResult.sandboxNotice ? otpCode : undefined,
    });
  } catch (err: any) {
    if (err?.digest?.startsWith('NEXT_')) throw err;
    console.error('API /api/auth/two-factor-email-send error:', err);
    return NextResponse.json(
      { success: false, message: 'Could not send verification email. Please try again.' },
      { status: 500 }
    );
  }
}
