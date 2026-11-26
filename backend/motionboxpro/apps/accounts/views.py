from django.conf import settings
from django.contrib import auth
from django.contrib.auth.tokens import default_token_generator
from django.core.mail import send_mail
from django.utils.decorators import method_decorator
from django.utils.encoding import force_bytes
from django.utils.http import urlsafe_base64_encode
from django.views.decorators.csrf import ensure_csrf_cookie
from django.views.decorators.debug import sensitive_post_parameters
from rest_framework import status
from rest_framework.authentication import SessionAuthentication
from rest_framework.decorators import api_view, authentication_classes, permission_classes
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from motionboxpro.apps.recordings.quota import plan_status

from .models import User
from .plans import Plan
from .serializers import (
    GoldCardSerializer,
    LoginSerializer,
    PasswordResetConfirmSerializer,
    PasswordResetRequestSerializer,
    RegisterSerializer,
)


class CsrfCheckedSession(SessionAuthentication):
    """
    Session auth for the public POST endpoints (login, register, password reset).
    DRF only checks the CSRF token for users who are already logged in, so without
    this a site could log a visitor into an account the attacker controls.
    """

    def authenticate(self, request):
        self.enforce_csrf(request)
        return None


def _user_data(user):
    return {
        "id": user.pk,
        "email": user.email,
        "first_name": user.first_name,
        "last_name": user.last_name,
    }


@ensure_csrf_cookie
@api_view(["GET"])
@permission_classes([AllowAny])
def csrf(request):
    """Sets the csrftoken cookie. The React app calls this before its first POST."""
    return Response({"detail": "CSRF cookie set."})


@api_view(["POST"])
@authentication_classes([CsrfCheckedSession])
@permission_classes([AllowAny])
def register(request):
    serializer = RegisterSerializer(data=request.data)
    serializer.is_valid(raise_exception=True)
    serializer.save()

    # The same answer for a new email and a taken one. Nobody is logged in here; the email says what to do next.
    return Response({"detail": "Check your email for next steps."}, status=status.HTTP_201_CREATED)


@api_view(["POST"])
@authentication_classes([CsrfCheckedSession])
@permission_classes([AllowAny])
def login(request):
    serializer = LoginSerializer(data=request.data, context={"request": request})
    serializer.is_valid(raise_exception=True)
    user = serializer.validated_data["user"]
    auth.login(request, user)

    return Response(_user_data(user))


@api_view(["POST"])
@permission_classes([AllowAny])
def logout(request):
    # Ends this browser's session. Sessions on the user's other devices stay open.
    auth.logout(request)

    return Response(status=status.HTTP_204_NO_CONTENT)


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def me(request):
    return Response(_user_data(request.user))


@api_view(["POST"])
@authentication_classes([CsrfCheckedSession])
@permission_classes([AllowAny])
def password_reset(request):
    serializer = PasswordResetRequestSerializer(data=request.data)
    serializer.is_valid(raise_exception=True)
    user = User.objects.find_by_email(serializer.validated_data["email"])

    if user is not None and user.is_active:
        uid = urlsafe_base64_encode(force_bytes(user.pk))
        token = default_token_generator.make_token(user)
        link = f"{settings.FRONTEND_URL}/reset-password/{uid}/{token}"

        send_mail(
            subject="Reset your password",
            message=(
                "Open this link to choose a new password:\n\n"
                f"{link}\n\n"
                "If you didn't ask for this, you can ignore this email."
            ),
            from_email=settings.DEFAULT_FROM_EMAIL,
            recipient_list=[user.email],
        )

    # Same answer whether or not the email has an account, so this can't be used to find accounts
    return Response({"detail": "If that email has an account, a reset link is on its way."})


@api_view(["POST"])
@authentication_classes([CsrfCheckedSession])
@permission_classes([AllowAny])
def password_reset_confirm(request):
    serializer = PasswordResetConfirmSerializer(data=request.data)
    serializer.is_valid(raise_exception=True)
    user = serializer.validated_data["user"]

    # Django logs out the user's other sessions on their next request, because each session
    # stores a hash of the password it was created with.
    user.set_password(serializer.validated_data["new_password"])
    user.save(update_fields=["password"])

    return Response({"detail": "Your password has been changed. You can log in now."})


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def plan(request):
    """The logged-in user's plan, its limits and the storage they use."""
    return Response(plan_status(request.user))


@method_decorator(sensitive_post_parameters("card_number", "cvc"), name="dispatch")
class GoldView(APIView):
    """
    Switch to Gold. The card is checked (format, Luhn checksum, expiry) and then dropped:
    nothing is charged and no card details are stored. sensitive_post_parameters keeps the
    card number out of Django's error reports.
    """

    permission_classes = [IsAuthenticated]

    def post(self, request):
        serializer = GoldCardSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)

        request.user.plan = Plan.GOLD
        request.user.save(update_fields=["plan"])

        return Response(plan_status(request.user))


class SilverView(APIView):
    """Switch back to Silver. No card needed. Recordings already uploaded are kept."""

    permission_classes = [IsAuthenticated]

    def post(self, request):
        request.user.plan = Plan.SILVER
        request.user.save(update_fields=["plan"])

        return Response(plan_status(request.user))
