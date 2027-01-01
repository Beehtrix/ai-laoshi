---
课程: 概率论
类型: 公式速查
tags: [概率论]
---

导航：[[00-概率论总览]]

# 常见分布与核心公式一页速查表

## 离散分布

| 分布与记号 | 分布律与取值 | $E(X)$ | $\mathrm{Var}(X)$ | 性质与考场识别词 |
| --- | --- | --- | --- | --- |
| 0-1（二点）分布 $b(1,p)$ | $P(X=x)=p^xq^{1-x}$，$x=0,1$ | $p$ | $pq$ | 一次伯努利试验 |
| 二项分布 $b(n,p)$ | $P(X=k)=\binom{n}{k}p^kq^{n-k}$ | $np$ | $npq$ | n 次独立重复试验 |
| 泊松分布 $P(\lambda)$ | $P(X=k)=\frac{\lambda^k}{k!}e^{-\lambda}$ | $\lambda$ | $\lambda$ | 单位时间内的稀有事件 |

指数分布用率参数 $\lambda$。

## 期望与方差

$$E(aX+bY+c)=aE(X)+bE(Y)+c$$

$$\operatorname{Var}(aX+b)=a^2\operatorname{Var}(X)$$

$$\operatorname{Var}(X\pm Y)=\operatorname{Var}(X)+\operatorname{Var}(Y)\pm 2\operatorname{Cov}(X,Y)$$

## 协方差与相关系数

$$\operatorname{Cov}(X,Y)=E(XY)-E(X)E(Y)$$

$$\rho=\frac{\operatorname{Cov}(X,Y)}{\sigma_X\sigma_Y},\qquad |\rho|\le 1$$

独立一定不相关：独立 → 协方差为零；不相关不一定独立。二维正态分布时两者等价。

## 全概率公式

$$P(A)=\sum_iP(B_i)P(A\mid B_i)$$
