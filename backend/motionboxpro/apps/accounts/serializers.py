import re

from django.conf import settings
from django.contrib.auth import authenticate
from django.contrib.auth.hashers import make_password
from django.contrib.auth.password_validation import validate_password
from django.contrib.auth.tokens import default_token_generator
from django.core.mail import send_mail
from django.utils import timezone
from django.utils.encoding import force_str
from django.utils.http import urlsafe_base64_decode
from rest_framework import serializers

from .models import User


def luhn_valid(number: str) -> bool:
    """True if the digits pass the Luhn checksum that card numbers carry. It catches typos, not stolen or fake cards."""
    total = 0
    for position, character in enumerate(reversed(number)):
        digit = int(character)
        if position % 2 == 1:
            digit *= 2
            if digit > 9:
                digit -= 9
        total += digit

    return total % 10 == 0


class GoldCardSerializer(serializers.Serializer):
    """
    The card given when switching to Gold. It is only checked here (format, Luhn checksum,
    expiry date) and then thrown away: nothing is charged and no card details are stored.
    """

    card_number = serializers.CharField(write_only=True, max_length=40)
    expiry_month = serializers.IntegerField(
        min_value=1,
        max_value=12,
        error_messages={"invalid": "Choose the expiry month.", "required": "Choose the expiry month.",
                        "min_value": "Choose the expiry month.", "max_value": "Choose the expiry month."},
    )
    expiry_year = serializers.IntegerField(
        error_messages={"invalid": "Enter the expiry year as 2 or 4 digits.",
                        "required": "Enter the expiry year as 2 or 4 digits."},
    )
    cvc = serializers.CharField(write_only=True, max_length=4)

    def validate_expiry_year(self, value):
        # 2-digit years are read as 20YY, so "27" means 2027
        if 0 <= value < 100:
            value += 2000
        if not 2000 <= value <= 2100:
            raise serializers.ValidationError("Enter the expiry year as 2 or 4 digits.")

        return value

    def validate_card_number(self, value):
        digits = re.sub(r"[\s-]", "", value)
        if not re.fullmatch(r"[0-9]{13,19}", digits):
            raise serializers.ValidationError("The card number must be 13 to 19 digits. Spaces are fine.")
        if not luhn_valid(digits):
            raise serializers.ValidationError("This card number is not valid.")

        return digits

    def validate_cvc(self, value):
        if not re.fullmatch(r"[0-9]{3,4}", value):
            raise serializers.ValidationError("The security code is 3 or 4 digits.")

        return value

    def validate(self, attrs):
        today = timezone.localdate()
        if (attrs["expiry_year"], attrs["expiry_month"]) < (today.year, today.month):
            raise serializers.ValidationError({"expiry_month": ["This card has expired."]})

        return attrs


class RegisterSerializer(serializers.ModelSerializer):
    password = serializers.CharField(write_only=True)

    class Meta:
        model = User
        fields = ("email", "password", "first_name", "last_name")

    # Not a ModelSerializer unique check: that would say whether the email already has an account
    email = serializers.EmailField()

    def validate_email(self, value):
        return User.objects.normalize_email(value)

    def validate(self, attrs):
        candidate = User(email=attrs.get("email", ""), first_name=attrs.get("first_name", ""),
                         last_name=attrs.get("last_name", ""))
        validate_password(attrs["password"], user=candidate)
        return attrs

    def create(self, validated_data):
        """
        Creates the account, or leaves an existing one alone. Both paths send one email and do the same
        work, so the response and timing don't show whether the email already has an account.
        """
        email = validated_data["email"]
        existing = User.objects.filter(email__iexact=email).first()
        if existing is not None:
            make_password(validated_data["password"])
            message = (
                "Someone asked to create a MotionBoxPro account with this email, but you already have one.\n\n"
                f"Log in here: {settings.FRONTEND_URL}/login\n"
                f"Forgot your password? {settings.FRONTEND_URL}/forgot-password\n\n"
                "If this wasn't you, you can ignore this email."
            )
            user = existing
        else:
            user = User.objects.create_user(**validated_data)
            message = (
                "Welcome to MotionBoxPro. Your account is ready.\n\n"
                f"Log in here: {settings.FRONTEND_URL}/login"
            )

        send_mail(
            subject="Your MotionBoxPro account",
            message=message,
            from_email=settings.DEFAULT_FROM_EMAIL,
            recipient_list=[email],
        )

        return user


class LoginSerializer(serializers.Serializer):
    email = serializers.EmailField()
    password = serializers.CharField(write_only=True)

    def validate(self, attrs):
        account = User.objects.find_by_email(attrs["email"])
        user = None
        if account is not None:
            # Authenticate with the stored spelling, so any letter case of the email works
            user = authenticate(request=self.context.get("request"),
                                username=account.email, password=attrs["password"])
        if user is None:
            raise serializers.ValidationError("Wrong email or password.")

        attrs["user"] = user
        return attrs


class PasswordResetRequestSerializer(serializers.Serializer):
    email = serializers.EmailField()


class PasswordResetConfirmSerializer(serializers.Serializer):
    uid = serializers.CharField()
    token = serializers.CharField()
    new_password = serializers.CharField(write_only=True)

    def validate(self, attrs):
        invalid = "This reset link is invalid or has expired. Request a new one."
        try:
            user = User.objects.get(pk=force_str(urlsafe_base64_decode(attrs["uid"])))
        except (User.DoesNotExist, TypeError, ValueError, OverflowError):
            raise serializers.ValidationError(invalid)

        if not default_token_generator.check_token(user, attrs["token"]):
            raise serializers.ValidationError(invalid)

        validate_password(attrs["new_password"], user=user)
        attrs["user"] = user
        return attrs
