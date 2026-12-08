"""
이탈 예측 모델 학습 스크립트
Random Forest 분류기로 고객 이탈 여부 예측
더미 데이터를 생성하여 학습하고 모델을 저장
"""

import os
import random
import numpy as np
from sklearn.ensemble import RandomForestClassifier
from sklearn.model_selection import train_test_split
from sklearn.metrics import classification_report
import joblib


def generate_training_data(n=2000):
    """더미 학습 데이터 생성 (이탈 여부 라벨 포함)"""
    data = []
    labels = []
    for _ in range(n):
        contract_months = random.randint(1, 36)
        login_frequency = random.randint(0, 30)
        support_tickets = random.randint(0, 10)
        payment_delays = random.randint(0, 6)
        activity_trend = random.randint(-100, 100)
        last_login_days = random.randint(1, 60)

        # 이탈 확률 계산 (휴리스틱)
        churn_prob = 0.15
        churn_prob += payment_delays * 0.06
        churn_prob += support_tickets * 0.04
        churn_prob += (activity_trend < 0) * abs(activity_trend) * 0.003
        churn_prob += last_login_days * 0.008
        churn_prob -= login_frequency * 0.015
        churn_prob -= min(contract_months, 24) * 0.004
        churn_prob = max(0.01, min(0.95, churn_prob))

        label = 1 if random.random() < churn_prob else 0
        data.append([contract_months, login_frequency, support_tickets,
                      payment_delays, activity_trend, last_login_days])
        labels.append(label)

    return np.array(data), np.array(labels)


def train():
    print("학습 데이터 생성 중...")
    X, y = generate_training_data(2000)

    X_train, X_test, y_train, y_test = train_test_split(
        X, y, test_size=0.2, random_state=42
    )

    print("Random Forest 모델 학습 중...")
    model = RandomForestClassifier(
        n_estimators=100,
        max_depth=10,
        random_state=42,
        class_weight="balanced",
    )
    model.fit(X_train, y_train)

    print("\n모델 평가:")
    y_pred = model.predict(X_test)
    print(classification_report(y_test, y_pred, target_names=["유지", "이탈"]))

    # 특징 중요도
    feature_names = ["계약개월수", "로그인빈도", "지원티켓", "결제지연", "활동추세", "최근로그인일"]
    importances = model.feature_importances_
    print("\n특징 중요도:")
    for name, imp in sorted(zip(feature_names, importances), key=lambda x: -x[1]):
        print(f"  {name}: {imp:.4f}")

    # 모델 저장
    model_dir = os.path.dirname(os.path.abspath(__file__))
    model_path = os.path.join(model_dir, "churn_model.joblib")
    joblib.dump(model, model_path)
    print(f"\n모델 저장 완료: {model_path}")

    return model


if __name__ == "__main__":
    train()
