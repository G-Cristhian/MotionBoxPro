from django.contrib.auth.models import AbstractUser, BaseUserManager
from django.db import models

from .plans import Plan


def normalize_email(email):
    """
    The one form every email is stored and compared in: trimmed and lowercase. Django's own
    normalize_email only lowercases the domain, which let John@x.com and john@x.com become two accounts.
    """
    return (email or "").strip().lower()


class UserManager(BaseUserManager):
    use_in_migrations = True

    @classmethod
    def normalize_email(cls, email):
        return normalize_email(email)

    def find_by_email(self, email):
        """
        The account with this email, whatever letter case it was typed or stored in. None if there is
        none, or if more than one matches (accounts that were stored before this rule can clash).
        """
        matches = list(self.filter(email__iexact=normalize_email(email))[:2])

        return matches[0] if len(matches) == 1 else None

    def _create_user(self, email, password, **extra_fields):
        if not email:
            raise ValueError("Users must have an email address")

        user = self.model(email=self.normalize_email(email), **extra_fields)
        user.set_password(password)
        user.save(using=self._db)

        return user

    def create_user(self, email, password=None, **extra_fields):
        extra_fields.setdefault("is_staff", False)
        extra_fields.setdefault("is_superuser", False)

        return self._create_user(email, password, **extra_fields)

    def create_superuser(self, email, password=None, **extra_fields):
        extra_fields.setdefault("is_staff", True)
        extra_fields.setdefault("is_superuser", True)

        if extra_fields.get("is_staff") is not True:
            raise ValueError("Superuser must have is_staff=True")
        if extra_fields.get("is_superuser") is not True:
            raise ValueError("Superuser must have is_superuser=True")

        return self._create_user(email, password, **extra_fields)


class User(AbstractUser):
    # Log in with email instead of a username
    username = None
    email = models.EmailField("email address", unique=True)
    # Silver (free) or Gold. Limits are in plans.py
    plan = models.CharField(max_length=10, choices=Plan.choices, default=Plan.SILVER)

    USERNAME_FIELD = "email"
    REQUIRED_FIELDS = []

    objects = UserManager()

    def save(self, *args, **kwargs):
        # Covers the admin and shell too, not only create_user
        self.email = normalize_email(self.email)
        super().save(*args, **kwargs)

    def __str__(self):
        return self.email
